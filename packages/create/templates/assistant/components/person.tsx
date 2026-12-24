import { Avatar, AvatarFallback } from "@/components/ui/avatar";

export function PersonAvatar({ name, className, size }: { name: string; className?: string; size?: "sm" | "default" | "lg" }) {
  return <Avatar size={size} className={className}><AvatarFallback>{name.split(" ").map(word => word[0]).join("")}</AvatarFallback></Avatar>;
}
