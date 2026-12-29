import { formatTimestamp } from "../../lib/format";

export function Timestamp(props: { iso: string }) {
  return (
    <time datetime={props.iso} title={props.iso}>
      {formatTimestamp(props.iso)}
    </time>
  );
}
