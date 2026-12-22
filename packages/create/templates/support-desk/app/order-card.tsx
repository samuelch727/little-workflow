import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export type Order = { id: string; item: string; total: number; orderedOn: string; deliveredOn: string | null };

const day = new Intl.DateTimeFormat("en", { day: "numeric", month: "long", timeZone: "UTC" });
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function OrderCard({ order, today }: { order: Order; today: string }) {
  const rows = [
    ["Ordered", day.format(new Date(order.orderedOn))],
    ["Delivered", order.deliveredOn ? day.format(new Date(order.deliveredOn)) : "Not yet"],
    ["Total", money.format(order.total)],
    ["Today", day.format(new Date(today))],
  ];
  return <Card size="sm" className="max-md:rounded-none max-md:border-b max-md:ring-0">
    <CardHeader>
      <CardTitle>{order.item}</CardTitle>
      <CardDescription>{order.id}</CardDescription>
      <CardAction><Badge variant="secondary">{order.deliveredOn ? "Delivered" : "Being packed"}</Badge></CardAction>
    </CardHeader>
    <CardContent className="max-md:hidden">
      <dl className="grid grid-cols-2 gap-y-2">
        {rows.map(([name, value]) => <div key={name} className="contents">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="text-right tabular-nums">{value}</dd>
        </div>)}
      </dl>
    </CardContent>
  </Card>;
}
