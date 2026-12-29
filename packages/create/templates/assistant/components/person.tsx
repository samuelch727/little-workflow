import { Avatar, AvatarFallback } from "@/components/ui/avatar";

export function PersonAvatar({ name, className, size }: { name: string; className?: string; size?: "sm" | "default" | "lg" }) {
  return <Avatar size={size} className={className}><AvatarFallback>{name.split(" ").map(word => word[0]).join("")}</AvatarFallback></Avatar>;
}

/** What colleagues call a person. The whole name when `others` have the same first one. */
export function firstName(name: string, others: string[] = []) {
  const first = name.split(" ")[0]!;
  return others.filter(other => other.split(" ")[0] === first).length > 1 ? name : first;
}
