declare module "*?raw" {
  const content: string;
  export default content;
}

interface ImportMetaGlobOptions<Eager extends boolean = boolean> {
  as?: string;
  eager?: Eager;
  import?: string;
  query?: string | Record<string, string | number | boolean>;
  exhaustive?: boolean;
}

interface ImportMeta {
  glob<T = unknown>(
    glob: string | string[],
    options?: ImportMetaGlobOptions<false>
  ): Record<string, () => Promise<T>>;
  glob<T = unknown>(
    glob: string | string[],
    options: ImportMetaGlobOptions<true> & { eager: true }
  ): Record<string, T>;
}
