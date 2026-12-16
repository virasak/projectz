import {
  createToaster,
  Toast as SdkToast,
  ToastRegion as SdkToastRegion,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastTitle,
  type ToastType,
  toast,
} from "@ui-sdk/solid/toast";
import { type ComponentProps, Match, omit, Show, Switch } from "solid-js";
import { combineClass } from "./classes";

function ToastStatusIcon(props: { type: ToastType }) {
  return (
    <Switch
      fallback={
        <svg
          class="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6.5" />
          <path d="M8 7.5v3.5" />
          <circle cx="8" cy="5.1" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      }
    >
      <Match when={props.type === "success"}>
        <svg
          class="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6.5" />
          <path d="M5.2 8.2l2 2 3.6-4" />
        </svg>
      </Match>
      <Match when={props.type === "error"}>
        <svg
          class="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6.5" />
          <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" />
        </svg>
      </Match>
      <Match when={props.type === "warning"}>
        <svg
          class="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M8 2.2l6 11H2l6-11z" />
          <path d="M8 6.5v3" />
          <circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      </Match>
    </Switch>
  );
}

function CloseIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export type AppToastRegionProps = Omit<ComponentProps<typeof SdkToastRegion>, "children">;

export function ToastRegion(props: AppToastRegionProps) {
  const rest = omit(props, "side", "align", "class");

  return (
    <SdkToastRegion
      {...rest}
      side={props.side ?? "bottom"}
      align={props.align ?? "end"}
      aria-label="Notifications"
      class={combineClass("toast-region", props.class)}
    >
      {(toastData) => (
        <SdkToast class="toast-item">
          <ToastStatusIcon type={toastData.type} />
          <div class="toast-body">
            <ToastTitle class="toast-title" />
            <ToastDescription class="toast-description" />
          </div>
          <Show when={toastData.action}>
            <ToastAction class="ui-btn" data-size="sm" />
          </Show>
          <ToastClose class="toast-close" aria-label="Dismiss notification">
            <CloseIcon />
          </ToastClose>
        </SdkToast>
      )}
    </SdkToastRegion>
  );
}

export {
  createToaster,
  SdkToast as Toast,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastTitle,
  toast,
};
