import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/api/routes";
import { WorkItemMediaOutputSchema } from "../src/domain/schemas";
import { DomainError } from "../src/lib/errors";
import {
  MAX_MEDIA_BYTES,
  putPublicMediaArtifact,
  readStreamWithByteLimit,
} from "../src/services/artifacts";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const MediaEnvelopeSchema = z.object({
  media: WorkItemMediaOutputSchema,
});

const MULTIPART_OVERHEAD_BYTES = 256 * 1024;

function makeTrackingStream(
  chunks: Uint8Array[],
  onCancel?: () => void | Promise<void>
): {
  stream: ReadableStream<Uint8Array>;
  getPullCount: () => number;
  getCancelled: () => boolean;
} {
  let index = 0;
  let pullCount = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pullCount += 1;
        const chunk = chunks[index];
        index += 1;
        if (!chunk) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
        return onCancel?.();
      },
    },
    { highWaterMark: 0 }
  );
  return {
    stream,
    getPullCount: () => pullCount,
    getCancelled: () => cancelled,
  };
}

function makePngBuffer(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  const header = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < header.length && i < size; i += 1) {
    bytes[i] = header[i] ?? 0;
  }
  return bytes;
}

async function setupMediaFixture(projectKey: string) {
  const project = await seedProject({ key: projectKey });
  const builder = await seedActor({
    id: `${projectKey.toLowerCase()}-builder`,
    displayName: "Media Limit Builder",
    role: "builder_agent",
    scopes: ["tasks:read", "tasks:create", "tasks:write"],
  });
  const stub = env.PROJECT_COORDINATOR.getByName(project.id);
  const workItem = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "feature",
    title: "Media upload limit check",
    specMarkdown: "Enforce upload limit before buffering",
    acceptanceCriteria: ["Oversized uploads return 413"],
    createdBy: builder.actor.id,
  });
  return { project, builder, workItem };
}

function createFakeFormData(file: File, label: string): FormData {
  const form = new FormData();
  const getter = (key: string): File | string | null => {
    if (key === "file") return file;
    if (key === "label") return label;
    return null;
  };
  Object.defineProperty(form, "get", {
    value: getter,
    configurable: true,
  });
  return form;
}

function createPatchedFile(
  bytes: Uint8Array,
  name: string,
  type: string,
  overrides: { size?: number; stream?: () => ReadableStream<Uint8Array> }
): File {
  const file = new File([bytes], name, { type });
  if (overrides.size !== undefined) {
    Object.defineProperty(file, "size", {
      value: overrides.size,
      configurable: true,
    });
  }
  if (overrides.stream !== undefined) {
    Object.defineProperty(file, "stream", {
      value: overrides.stream,
      configurable: true,
    });
  }
  return file;
}

function makeMultipartOverflowChunks(maxBytes: number): Uint8Array[] {
  const prefix = new TextEncoder().encode(
    '------testboundary\r\nContent-Disposition: form-data; name="file"; filename="big.png"\r\nContent-Type: image/png\r\n\r\n'
  );
  return [prefix, makePngBuffer(maxBytes - prefix.byteLength), new Uint8Array(1), new Uint8Array(1024)];
}

async function readStoredMediaBytes(r2Key: string): Promise<Uint8Array> {
  const object = await env.ARTIFACTS_BUCKET.get(r2Key);
  if (!object) {
    throw new Error(`Expected stored media object at '${r2Key}'`);
  }
  return new Uint8Array(await object.arrayBuffer());
}

describe("media upload byte limit", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("readStreamWithByteLimit", () => {
    it("returns an empty ArrayBuffer for a null stream", async () => {
      const result = await readStreamWithByteLimit(null, 16);
      expect(result).toBeInstanceOf(ArrayBuffer);
      expect(result.byteLength).toBe(0);
    });

    it("concatenates multi-chunk streams accurately including non-zero byteOffset views", async () => {
      const backing = new Uint8Array([99, 10, 20, 30, 88]);
      const subView = backing.subarray(1, 4);
      expect(subView.byteOffset).toBe(1);

      const { stream } = makeTrackingStream([
        new Uint8Array([1, 2]),
        new Uint8Array(0),
        subView,
        new Uint8Array([40]),
      ]);
      const result = await readStreamWithByteLimit(stream, 6);
      expect(new Uint8Array(result)).toEqual(new Uint8Array([1, 2, 10, 20, 30, 40]));
    });

    it("succeeds when total bytes equal maxBytes exactly", async () => {
      const { stream } = makeTrackingStream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
      const result = await readStreamWithByteLimit(stream, 5);
      expect(new Uint8Array(result)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    });

    it("cancels reader and throws PAYLOAD_TOO_LARGE (413) without pulling trailing chunks", async () => {
      let pullCount = 0;
      let cancelled = false;
      const chunks = [new Uint8Array(3), new Uint8Array(3), new Uint8Array(3)];
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks[pullCount];
            pullCount += 1;
            if (!chunk) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 }
      );

      let caught: unknown;
      try {
        await readStreamWithByteLimit(stream, 5);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DomainError);
      if (caught instanceof DomainError) {
        expect(caught.code).toBe("PAYLOAD_TOO_LARGE");
        expect(caught.statusCode).toBe(413);
      }
      expect(cancelled).toBe(true);
      expect(pullCount).toBe(2);
    });

    it("ignores reader.cancel() errors and still throws PAYLOAD_TOO_LARGE", async () => {
      let cancelCalled = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(new Uint8Array(4));
          },
          cancel() {
            cancelCalled = true;
            throw new Error("cancel boom");
          },
        },
        { highWaterMark: 0 }
      );

      let caught: unknown;
      try {
        await readStreamWithByteLimit(stream, 3);
      } catch (err) {
        caught = err;
      }

      expect(cancelCalled).toBe(true);
      expect(caught).toBeInstanceOf(DomainError);
      if (caught instanceof DomainError) {
        expect(caught.code).toBe("PAYLOAD_TOO_LARGE");
        expect(caught.statusCode).toBe(413);
      }
    });
  });

  describe("putPublicMediaArtifact", () => {
    it("rejects MAX_MEDIA_BYTES + 1 with PAYLOAD_TOO_LARGE (413)", async () => {
      const oversized = makePngBuffer(MAX_MEDIA_BYTES + 1);
      const buffer = new ArrayBuffer(oversized.byteLength);
      new Uint8Array(buffer).set(oversized);

      let caught: unknown;
      try {
        await putPublicMediaArtifact(env.ARTIFACTS_BUCKET, "wi-limit", "image/png", buffer);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DomainError);
      if (caught instanceof DomainError) {
        expect(caught.code).toBe("PAYLOAD_TOO_LARGE");
        expect(caught.statusCode).toBe(413);
      }
    });
  });

  describe("POST /api/v1/work-items/:id/media", () => {
    it("rejects raw upload with Content-Length > MAX_MEDIA_BYTES without pulling body stream", async () => {
      const { builder, workItem } = await setupMediaFixture("ML1");
      const { stream, getPullCount } = makeTrackingStream([new Uint8Array([1, 2, 3])]);
      const request = new Request(
        `https://example.com/api/v1/work-items/${workItem.id}/media?label=oversized-cl`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "image/png",
            "Content-Length": String(MAX_MEDIA_BYTES + 1),
          },
          body: stream,
        }
      );

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(getPullCount()).toBe(0);
    });

    it("rejects raw chunked upload without Content-Length and cancels without pulling remaining chunks", async () => {
      const { builder, workItem } = await setupMediaFixture("ML2");
      const chunkSize = 2 * 1024 * 1024;
      const chunks = [
        makePngBuffer(chunkSize),
        new Uint8Array(chunkSize),
        new Uint8Array(chunkSize),
        new Uint8Array(chunkSize),
      ];
      expect(chunkSize * 3).toBeGreaterThan(MAX_MEDIA_BYTES);

      let pullCount = 0;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks[pullCount];
            pullCount += 1;
            if (!chunk) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 }
      );

      const request = new Request(
        `https://example.com/api/v1/work-items/${workItem.id}/media?label=chunked-over`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "image/png",
          },
          body: stream,
        }
      );
      expect(request.headers.get("Content-Length")).toBeNull();

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(cancelled).toBe(true);
      expect(pullCount).toBe(3);
    });

    it("rejects raw upload with understated Content-Length and cancels the reader", async () => {
      const { builder, workItem } = await setupMediaFixture("ML3");
      let cancelled = false;
      const chunks = [makePngBuffer(MAX_MEDIA_BYTES), new Uint8Array(1), new Uint8Array(1024)];
      let pullCount = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks[pullCount];
            pullCount += 1;
            if (!chunk) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 }
      );

      const request = new Request(
        `https://example.com/api/v1/work-items/${workItem.id}/media?label=lying-cl`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "image/png",
            "Content-Length": "100",
          },
          body: stream,
        }
      );

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(cancelled).toBe(true);
      expect(pullCount).toBe(2);
    });

    it.each(["abc", "-10"])(
      "falls through to streaming cap for invalid Content-Length '%s'",
      async (invalidContentLength) => {
        const { builder, workItem } = await setupMediaFixture(
          invalidContentLength === "abc" ? "ML4" : "ML5"
        );
        let cancelled = false;
        const chunks = [makePngBuffer(MAX_MEDIA_BYTES), new Uint8Array(1)];
        let index = 0;
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              const chunk = chunks[index];
              index += 1;
              if (!chunk) {
                controller.close();
                return;
              }
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 }
        );

        const request = new Request(
          `https://example.com/api/v1/work-items/${workItem.id}/media?label=bad-cl`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${builder.token}`,
              "Content-Type": "image/png",
              "Content-Length": invalidContentLength,
            },
            body: stream,
          }
        );

        const res = await createApp().fetch(request, env, createExecutionContext());
        expect(res.status).toBe(413);
        const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
        expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
        expect(cancelled).toBe(true);
      }
    );

    it("rejects raw upload with overflowing all-digit Content-Length without reading stream", async () => {
      const { builder, workItem } = await setupMediaFixture("ML6");
      const { stream, getPullCount } = makeTrackingStream([new Uint8Array([1, 2, 3])]);
      const request = new Request(
        `https://example.com/api/v1/work-items/${workItem.id}/media?label=huge-cl`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "image/png",
            "Content-Length": "99999999999999999999999999",
          },
          body: stream,
        }
      );

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(getPullCount()).toBe(0);
    });

    it("rejects multipart upload with Content-Length > MAX_MEDIA_BYTES + 256 KiB before calling formData()", async () => {
      const { builder, workItem } = await setupMediaFixture("ML7");
      const { stream, getPullCount } = makeTrackingStream([new Uint8Array([1, 2, 3])]);
      const request = new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "multipart/form-data; boundary=----testboundary",
          "Content-Length": String(MAX_MEDIA_BYTES + MULTIPART_OVERHEAD_BYTES + 1),
        },
        body: stream,
      });
      const formDataSpy = vi.spyOn(Request.prototype, "formData");

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(getPullCount()).toBe(0);
      expect(formDataSpy).not.toHaveBeenCalled();
    });

    it("rejects multipart upload with oversized file before reading file stream", async () => {
      const { builder, workItem } = await setupMediaFixture("ML8");
      const streamSpy = vi.fn(() => makeTrackingStream([new Uint8Array([1])]).stream);
      const oversizedFile = createPatchedFile(new Uint8Array([1, 2, 3]), "big.png", "image/png", {
        size: MAX_MEDIA_BYTES + 1,
        stream: streamSpy,
      });

      const stubbedRequest = new Request(
        `https://example.com/api/v1/work-items/${workItem.id}/media`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "multipart/form-data; boundary=----testboundary",
          },
          body: "------testboundary--\r\n",
        }
      );
      let observedSelf: Request | undefined;
      let observedContentType: string | null | undefined;
      let observedContentLength: string | null | undefined;
      const formDataSpy = vi.spyOn(Request.prototype, "formData").mockImplementationOnce(function (
        this: Request
      ) {
        observedSelf = this;
        observedContentType = this.headers.get("Content-Type");
        observedContentLength = this.headers.get("Content-Length");
        return Promise.resolve(createFakeFormData(oversizedFile, "oversized-file"));
      });

      const stubbedRes = await createApp().fetch(stubbedRequest, env, createExecutionContext());
      expect(stubbedRes.status).toBe(413);
      const stubbedBody = await parseJsonResponse(stubbedRes, ErrorEnvelopeSchema);
      expect(stubbedBody.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(formDataSpy).toHaveBeenCalledTimes(1);
      expect(observedSelf).not.toBe(stubbedRequest);
      expect(observedContentType).toBe("multipart/form-data; boundary=----testboundary");
      expect(observedContentLength).toBeNull();
      expect(streamSpy).not.toHaveBeenCalled();

      const realForm = new FormData();
      realForm.append("file", new File([makePngBuffer(MAX_MEDIA_BYTES + 1)], "real-big.png", { type: "image/png" }));
      realForm.append("label", "real-oversized");
      const realRequest = new Request(
        `https://example.com/api/v1/work-items/${workItem.id}/media`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
          },
          body: realForm,
        }
      );
      const realRes = await createApp().fetch(realRequest, env, createExecutionContext());
      expect(realRes.status).toBe(413);
      const realBody = await parseJsonResponse(realRes, ErrorEnvelopeSchema);
      expect(realBody.error.code).toBe("PAYLOAD_TOO_LARGE");
    });

    it("cancels reader and returns 413 when multipart file.size is understated", async () => {
      const { builder, workItem } = await setupMediaFixture("ML9");
      let cancelled = false;
      let pullCount = 0;
      const chunks = [makePngBuffer(MAX_MEDIA_BYTES), new Uint8Array(1), new Uint8Array(100)];
      const fakeStream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks[pullCount];
            pullCount += 1;
            if (!chunk) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 }
      );
      const understatedFile = createPatchedFile(
        new Uint8Array([1, 2, 3]),
        "lying.png",
        "image/png",
        {
          size: 10,
          stream: () => fakeStream,
        }
      );

      const request = new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "multipart/form-data; boundary=----testboundary",
          "Content-Length": "100",
        },
        body: "------testboundary--\r\n",
      });
      let observedSelf: Request | undefined;
      let observedContentType: string | null | undefined;
      let observedContentLength: string | null | undefined;
      const formDataSpy = vi.spyOn(Request.prototype, "formData").mockImplementationOnce(function (
        this: Request
      ) {
        observedSelf = this;
        observedContentType = this.headers.get("Content-Type");
        observedContentLength = this.headers.get("Content-Length");
        return Promise.resolve(createFakeFormData(understatedFile, "understated-file"));
      });

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(formDataSpy).toHaveBeenCalledTimes(1);
      expect(observedSelf).not.toBe(request);
      expect(observedContentType).toBe("multipart/form-data; boundary=----testboundary");
      expect(observedContentLength).toBeNull();
      expect(cancelled).toBe(true);
      expect(pullCount).toBe(2);
    });

    it("rejects chunked multipart upload without Content-Length and cancels without pulling trailing chunks", async () => {
      const { builder, workItem } = await setupMediaFixture("ML12");
      const chunks = makeMultipartOverflowChunks(MAX_MEDIA_BYTES + MULTIPART_OVERHEAD_BYTES);
      const { stream, getPullCount, getCancelled } = makeTrackingStream(chunks);
      const request = new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "multipart/form-data; boundary=----testboundary",
        },
        body: stream,
      });
      expect(request.headers.get("Content-Length")).toBeNull();
      const formDataSpy = vi.spyOn(Request.prototype, "formData");

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(formDataSpy).not.toHaveBeenCalled();
      expect(getCancelled()).toBe(true);
      expect(getPullCount()).toBe(3);
      expect(getPullCount()).toBeLessThan(chunks.length);
    });

    it("rejects multipart upload with understated Content-Length and cancels without pulling trailing chunks", async () => {
      const { builder, workItem } = await setupMediaFixture("ML13");
      const chunks = makeMultipartOverflowChunks(MAX_MEDIA_BYTES + MULTIPART_OVERHEAD_BYTES);
      const { stream, getPullCount, getCancelled } = makeTrackingStream(chunks);
      const request = new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "multipart/form-data; boundary=----testboundary",
          "Content-Length": "100",
        },
        body: stream,
      });
      const formDataSpy = vi.spyOn(Request.prototype, "formData");

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(formDataSpy).not.toHaveBeenCalled();
      expect(getCancelled()).toBe(true);
      expect(getPullCount()).toBe(3);
      expect(getPullCount()).toBeLessThan(chunks.length);
    });

    it.each(["abc", "-10"])(
      "falls through to streaming cap for multipart upload with invalid Content-Length '%s'",
      async (invalidContentLength) => {
        const { builder, workItem } = await setupMediaFixture(
          invalidContentLength === "abc" ? "ML14" : "ML15"
        );
        const chunks = makeMultipartOverflowChunks(MAX_MEDIA_BYTES + MULTIPART_OVERHEAD_BYTES);
        const { stream, getPullCount, getCancelled } = makeTrackingStream(chunks);
        const request = new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "multipart/form-data; boundary=----testboundary",
            "Content-Length": invalidContentLength,
          },
          body: stream,
        });
        const formDataSpy = vi.spyOn(Request.prototype, "formData");

        const res = await createApp().fetch(request, env, createExecutionContext());
        expect(res.status).toBe(413);
        const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
        expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
        expect(formDataSpy).not.toHaveBeenCalled();
        expect(getCancelled()).toBe(true);
        expect(getPullCount()).toBe(3);
        expect(getPullCount()).toBeLessThan(chunks.length);
      }
    );

    it("accepts valid raw upload at exact MAX_MEDIA_BYTES (5 MiB)", async () => {
      const { builder, workItem } = await setupMediaFixture("ML10");
      const payload = makePngBuffer(MAX_MEDIA_BYTES);
      const request = new Request(
        `https://example.com/api/v1/work-items/${workItem.id}/media?label=exact-raw`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "image/png",
            "Content-Length": String(MAX_MEDIA_BYTES),
          },
          body: payload,
        }
      );

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(201);
      const { media } = await parseJsonResponse(res, MediaEnvelopeSchema);
      expect(media.byteSize).toBe(MAX_MEDIA_BYTES);
    });

    it("accepts valid multipart uploads under and at exact MAX_MEDIA_BYTES", async () => {
      const { builder, workItem } = await setupMediaFixture("ML11");

      const smallForm = new FormData();
      const smallBytes = makePngBuffer(64);
      smallForm.append("file", new File([smallBytes], "small.png", { type: "image/png" }));
      smallForm.append("label", "small-multipart");
      const smallRes = await createApp().fetch(
        new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
          method: "POST",
          headers: { Authorization: `Bearer ${builder.token}` },
          body: smallForm,
        }),
        env,
        createExecutionContext()
      );
      expect(smallRes.status).toBe(201);
      const { media: smallMedia } = await parseJsonResponse(smallRes, MediaEnvelopeSchema);
      expect(smallMedia.byteSize).toBe(64);
      expect(await readStoredMediaBytes(smallMedia.r2Key)).toEqual(smallBytes);

      const exactForm = new FormData();
      const exactBytes = makePngBuffer(MAX_MEDIA_BYTES);
      exactForm.append("file", new File([exactBytes], "exact.png", { type: "image/png" }));
      exactForm.append("label", "exact-multipart");
      const exactRes = await createApp().fetch(
        new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
          method: "POST",
          headers: { Authorization: `Bearer ${builder.token}` },
          body: exactForm,
        }),
        env,
        createExecutionContext()
      );
      expect(exactRes.status).toBe(201);
      const { media: exactMedia } = await parseJsonResponse(exactRes, MediaEnvelopeSchema);
      expect(exactMedia.byteSize).toBe(MAX_MEDIA_BYTES);
      expect(await readStoredMediaBytes(exactMedia.r2Key)).toEqual(exactBytes);
    });

    it("preserves metadata and bytes for valid multipart uploads with pair fields", async () => {
      const { builder, workItem } = await setupMediaFixture("ML16");
      const payload = makePngBuffer(128);
      payload[127] = 42;

      const form = new FormData();
      form.append("file", new File([payload], "before.png", { type: "image/png" }));
      form.append("label", "homepage-before");
      form.append("pairGroup", "hero-layout");
      form.append("pairRole", "before");

      const res = await createApp().fetch(
        new Request(`https://example.com/api/v1/work-items/${workItem.id}/media`, {
          method: "POST",
          headers: { Authorization: `Bearer ${builder.token}` },
          body: form,
        }),
        env,
        createExecutionContext()
      );

      expect(res.status).toBe(201);
      const { media } = await parseJsonResponse(res, MediaEnvelopeSchema);
      expect(media.label).toBe("homepage-before");
      expect(media.pairGroup).toBe("hero-layout");
      expect(media.pairRole).toBe("before");
      expect(media.contentType).toBe("image/png");
      expect(media.byteSize).toBe(payload.byteLength);
      expect(await readStoredMediaBytes(media.r2Key)).toEqual(payload);
    });
  });
});
