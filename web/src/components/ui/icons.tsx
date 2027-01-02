import type { JSX } from "@solidjs/web";
import {
  Activity as ActivityNode,
  AlertCircle as AlertCircleNode,
  AlertTriangle as AlertTriangleNode,
  ArrowDown as ArrowDownNode,
  ArrowLeft as ArrowLeftNode,
  ArrowRight as ArrowRightNode,
  ArrowUpDown as ArrowUpDownNode,
  ArrowUp as ArrowUpNode,
  Bell as BellNode,
  BellOff as BellOffNode,
  BellRing as BellRingNode,
  BookOpen as BookOpenNode,
  Bug as BugNode,
  CheckCircle2 as CheckCircle2Node,
  Check as CheckNode,
  ChevronDown as ChevronDownNode,
  ChevronLeft as ChevronLeftNode,
  ChevronRight as ChevronRightNode,
  Clock as ClockNode,
  Coins as CoinsNode,
  Copy as CopyNode,
  Cpu as CpuNode,
  ExternalLink as ExternalLinkNode,
  Eye as EyeNode,
  EyeOff as EyeOffNode,
  Fingerprint as FingerprintNode,
  GitBranch as GitBranchNode,
  GripVertical as GripVerticalNode,
  type IconNode,
  ImagePlus as ImagePlusNode,
  Inbox as InboxNode,
  Info as InfoNode,
  KeyRound as KeyRoundNode,
  Laptop as LaptopNode,
  LayoutGrid as LayoutGridNode,
  Link2 as Link2Node,
  Lock as LockNode,
  PanelLeftClose as PanelLeftCloseNode,
  PanelLeft as PanelLeftNode,
  PanelLeftOpen as PanelLeftOpenNode,
  Pause as PauseNode,
  Pencil as PencilNode,
  Play as PlayNode,
  PlugZap as PlugZapNode,
  Plus as PlusNode,
  Radio as RadioNode,
  RefreshCw as RefreshCwNode,
  Rocket as RocketNode,
  Search as SearchNode,
  Settings as SettingsNode,
  ShieldAlert as ShieldAlertNode,
  ShieldCheck as ShieldCheckNode,
  Shield as ShieldNode,
  SlidersHorizontal as SlidersHorizontalNode,
  Sparkles as SparklesNode,
  Terminal as TerminalNode,
  Trash2 as Trash2Node,
  TrendingUp as TrendingUpNode,
  Workflow as WorkflowNode,
  XCircle as XCircleNode,
  X as XNode,
} from "lucide";
import { omit } from "solid-js";

export interface LucideIconProps extends JSX.SvgSVGAttributes<SVGSVGElement> {
  size?: number | string;
}

function renderIconElement(entry: IconNode[number]): JSX.Element {
  const [tag, attrs] = entry;
  switch (tag) {
    case "path":
      return <path {...attrs} />;
    case "circle":
      return <circle {...attrs} />;
    case "rect":
      return <rect {...attrs} />;
    case "line":
      return <line {...attrs} />;
    case "polyline":
      return <polyline {...attrs} />;
    case "polygon":
      return <polygon {...attrs} />;
    case "ellipse":
      return <ellipse {...attrs} />;
    default:
      return null;
  }
}

function createLucideIcon(iconNode: IconNode) {
  return function LucideIcon(props: LucideIconProps) {
    const rest = omit(props, "size", "children", "viewBox", "fill", "stroke");
    return (
      /* biome-ignore lint/a11y/noSvgWithoutTitle: Decorative Lucide icon wrapper defaults to aria-hidden="true" */
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={props.size ?? 24}
        height={props.size ?? 24}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden={props["aria-hidden"] ?? "true"}
        {...rest}
      >
        {iconNode.map(renderIconElement)}
      </svg>
    );
  };
}

export const Activity = createLucideIcon(ActivityNode);
export const AlertCircle = createLucideIcon(AlertCircleNode);
export const AlertTriangle = createLucideIcon(AlertTriangleNode);
export const ArrowDown = createLucideIcon(ArrowDownNode);
export const ArrowLeft = createLucideIcon(ArrowLeftNode);
export const ArrowRight = createLucideIcon(ArrowRightNode);
export const ArrowUp = createLucideIcon(ArrowUpNode);
export const ArrowUpDown = createLucideIcon(ArrowUpDownNode);
export const Bell = createLucideIcon(BellNode);
export const BellOff = createLucideIcon(BellOffNode);
export const BellRing = createLucideIcon(BellRingNode);
export const BookOpen = createLucideIcon(BookOpenNode);
export const Bug = createLucideIcon(BugNode);
export const Check = createLucideIcon(CheckNode);
export const CheckCircle2 = createLucideIcon(CheckCircle2Node);
export const ChevronDown = createLucideIcon(ChevronDownNode);
export const ChevronLeft = createLucideIcon(ChevronLeftNode);
export const ChevronRight = createLucideIcon(ChevronRightNode);
export const Clock = createLucideIcon(ClockNode);
export const Coins = createLucideIcon(CoinsNode);
export const Copy = createLucideIcon(CopyNode);
export const Cpu = createLucideIcon(CpuNode);
export const ExternalLink = createLucideIcon(ExternalLinkNode);
export const Eye = createLucideIcon(EyeNode);
export const EyeOff = createLucideIcon(EyeOffNode);
export const Fingerprint = createLucideIcon(FingerprintNode);
export const GitBranch = createLucideIcon(GitBranchNode);
export const GripVertical = createLucideIcon(GripVerticalNode);
export const ImagePlus = createLucideIcon(ImagePlusNode);
export const Inbox = createLucideIcon(InboxNode);
export const Info = createLucideIcon(InfoNode);
export const KeyRound = createLucideIcon(KeyRoundNode);
export const Laptop = createLucideIcon(LaptopNode);
export const LayoutGrid = createLucideIcon(LayoutGridNode);
export const Link2 = createLucideIcon(Link2Node);
export const Lock = createLucideIcon(LockNode);
export const PanelLeft = createLucideIcon(PanelLeftNode);
export const PanelLeftClose = createLucideIcon(PanelLeftCloseNode);
export const PanelLeftOpen = createLucideIcon(PanelLeftOpenNode);
export const Pause = createLucideIcon(PauseNode);
export const Pencil = createLucideIcon(PencilNode);
export const Play = createLucideIcon(PlayNode);
export const PlugZap = createLucideIcon(PlugZapNode);
export const Plus = createLucideIcon(PlusNode);
export const Radio = createLucideIcon(RadioNode);
export const RefreshCw = createLucideIcon(RefreshCwNode);
export const Rocket = createLucideIcon(RocketNode);
export const Search = createLucideIcon(SearchNode);
export const Settings = createLucideIcon(SettingsNode);
export const Shield = createLucideIcon(ShieldNode);
export const ShieldAlert = createLucideIcon(ShieldAlertNode);
export const ShieldCheck = createLucideIcon(ShieldCheckNode);
export const SlidersHorizontal = createLucideIcon(SlidersHorizontalNode);
export const Sparkles = createLucideIcon(SparklesNode);
export const Terminal = createLucideIcon(TerminalNode);
export const Trash2 = createLucideIcon(Trash2Node);
export const TrendingUp = createLucideIcon(TrendingUpNode);
export const Workflow = createLucideIcon(WorkflowNode);
export const X = createLucideIcon(XNode);
export const XCircle = createLucideIcon(XCircleNode);
