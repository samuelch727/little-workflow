import { littleDBFromEnv } from "@little-stack/littledb";
import seed from "../agents/desk/world/orders.json";
import { sampleCustomers } from "../world/sample-customers";
import { SupportDesk, type Customer } from "./support-desk";

export const dynamic = "force-dynamic";

const customers: Customer[] = sampleCustomers.map(({ id, name, orderId }) => {
  const { item, total, orderedOn, deliveredOn } = seed.orders.find(order => order.id === orderId)!;
  return { id, name, order: { id: orderId, item, total, orderedOn, deliveredOn } };
});

export default function Page() {
  const url = process.env.NEXT_PUBLIC_AGENT_URL;
  const managed = Boolean(url && process.env.LITTLEDB_USER_SECRET && process.env.DESK_SAMPLE_ACCESS_CODE);
  return <SupportDesk
    customers={customers}
    today={seed.asOf}
    agentUrl={managed ? url : undefined}
    feedback={managed && !littleDBFromEnv().offline}
  />;
}
