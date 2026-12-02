import { Image, LayoutTemplate, MessageCircle, Video, type LucideIcon } from "lucide-react";

export type MessageType = "TEXT" | "IMAGE" | "VIDEO" | "FLEX";

const parts: Readonly<Record<MessageType, { readonly label: string; readonly Icon: LucideIcon }>> = {
  TEXT: { label: "Text", Icon: MessageCircle },
  IMAGE: { label: "Image", Icon: Image },
  VIDEO: { label: "Video", Icon: Video },
  FLEX: { label: "Flex", Icon: LayoutTemplate },
};

export function MessageTypeIcon({ type }: { readonly type: MessageType }) {
  const { label, Icon } = parts[type];
  return (
    <span className="type-chip" title={label}>
      <Icon size={14} aria-hidden="true" />
      {label}
    </span>
  );
}
