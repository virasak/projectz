import {
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/solid/menu";
import { type Component, For } from "solid-js";
import {
  type CreateWorkItemDialogMode,
  QUICK_WORK_ITEM_PRESET_ORDER,
  QUICK_WORK_ITEM_PRESETS,
  type QuickWorkItemPreset,
} from "./QuickWorkItemDialog";
import { type ButtonSize, type ButtonVariant, resolveButtonClass } from "./ui/Button";
import {
  Bug,
  ChevronDown,
  type LucideIconProps,
  Plus,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
} from "./ui/icons";

export interface NewWorkItemMenuProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  onSelectMode: (mode: Exclude<CreateWorkItemDialogMode, null>) => void;
}

const PRESET_ICONS: Record<QuickWorkItemPreset, Component<LucideIconProps>> = {
  bug: Bug,
  feature: Sparkles,
  improvement: TrendingUp,
};

const MENU_ITEM_CLASS =
  "flex cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-sm text-text-primary select-none outline-none data-[highlighted]:bg-surface-muted data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50";

function isCreateMode(value: string): value is Exclude<CreateWorkItemDialogMode, null> {
  return value === "bug" || value === "feature" || value === "improvement" || value === "full";
}

export function NewWorkItemMenu(props: NewWorkItemMenuProps) {
  return (
    <Menu
      onAction={(value) => {
        if (isCreateMode(value)) {
          props.onSelectMode(value);
        }
      }}
    >
      <MenuTrigger
        class={resolveButtonClass(props.variant ?? "primary", props.size ?? "md", "group")}
        data-variant={props.variant ?? "primary"}
        data-size={props.size ?? "md"}
      >
        <Plus class="size-4 shrink-0" aria-hidden="true" />
        <span>New Work Item</span>
        <ChevronDown
          class="size-3.5 shrink-0 opacity-80 transition-transform duration-150 group-data-[open]:rotate-180"
          aria-hidden="true"
        />
      </MenuTrigger>
      <MenuContent
        sideOffset={6}
        align="end"
        class="fixed z-100 m-0 min-w-64 max-w-[min(320px,calc(100vw-1rem))] rounded-lg border border-border-strong bg-elevated p-1 text-text-primary shadow-xl outline-none opacity-100 transition-opacity duration-120 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[presentation=sheet]:pb-[max(0.5rem,env(safe-area-inset-bottom,0px))]"
      >
        <For each={QUICK_WORK_ITEM_PRESET_ORDER}>
          {(preset) => {
            const config = () => QUICK_WORK_ITEM_PRESETS[preset];
            const Icon = PRESET_ICONS[preset];
            return (
              <MenuItem
                value={preset}
                label={config().menuLabel}
                data-create-mode={preset}
                class={MENU_ITEM_CLASS}
              >
                <MenuItemIcon class="mt-0.5 inline-flex shrink-0 text-text-secondary">
                  <Icon class="size-4 shrink-0" aria-hidden="true" />
                </MenuItemIcon>
                <div class="flex min-w-0 flex-col">
                  <span class="font-medium leading-snug text-text-primary">
                    {config().menuLabel}
                  </span>
                  <span class="text-xs leading-snug text-text-secondary">
                    {config().menuDescription}
                  </span>
                </div>
              </MenuItem>
            );
          }}
        </For>

        <MenuSeparator class="my-1 h-px bg-border-subtle" />

        <MenuItem value="full" label="Full form…" data-create-mode="full" class={MENU_ITEM_CLASS}>
          <MenuItemIcon class="mt-0.5 inline-flex shrink-0 text-text-secondary">
            <SlidersHorizontal class="size-4 shrink-0" aria-hidden="true" />
          </MenuItemIcon>
          <div class="flex min-w-0 flex-col">
            <span class="font-medium leading-snug text-text-primary">Full form…</span>
            <span class="text-xs leading-snug text-text-secondary">
              All fields, specs, blockers &amp; budget
            </span>
          </div>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
