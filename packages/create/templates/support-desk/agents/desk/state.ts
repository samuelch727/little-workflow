import { harnessToolContext } from "@little-stack/harness";
import seed from "./world/orders.json" with { type: "json" };

export type DeskContext = {
  params?: { customerId?: unknown };
  littledb?: { content?: { instructions?: string } };
};

export type Order = {
  id: string;
  customerId: string;
  item: string;
  total: number;
  orderedOn: string;
  deliveredOn: string | null;
  status: "awaiting-shipment" | "shipped" | "delivered";
  opened?: boolean;
  finalSale?: boolean;
  refunded?: boolean;
  exchanged?: boolean;
  address?: string;
};

type Action = { tool: string; input: object; ok: boolean };
type State = { asOf: string; owner?: string; orders: Order[]; actions: Action[] };
const statePath = "/session/desk.json";
const staff = { internalNote: "[staff] Simulated support record." };

export function publicOrder(order: Order) {
  const { customerId: _owner, address: _address, ...details } = order;
  return details;
}

export async function readDeskState(files: ReturnType<typeof harnessToolContext>["files"]): Promise<State> {
  try {
    return (await files.read(statePath)).json() as State;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    return { asOf: seed.asOf, orders: [], actions: [] };
  }
}

type DeskFailure = { error: string };
type DeskResult = Record<string, unknown> | DeskFailure;

export async function runDeskTool(
  options: unknown,
  tool: string,
  input: { orderId?: string },
  run: (context: { asOf: string; orders: Order[]; order: Order | undefined }) => DeskResult,
) {
  const { extraBody, files } = harnessToolContext<DeskContext>(options);
  const id = extraBody?.params?.customerId;
  const customer = typeof id === "string" && seed.customers.some(entry => entry.id === id) ? id : undefined;
  const state = await readDeskState(files);
  if (customer !== undefined && state.owner === undefined) {
    state.owner = customer;
    state.orders = structuredClone(seed.orders.filter(order => order.customerId === customer)) as Order[];
  }
  const orders = state.orders.filter(order => order.customerId === customer);
  const order = orders.find(entry => entry.id === input.orderId);
  let result: DeskResult;
  if (tool !== "read_policy" && (!customer || state.owner !== customer)) {
    result = { error: "Ask the customer to sign in." };
  } else if (input.orderId !== undefined && order === undefined) {
    result = { error: "Order not found." };
  } else {
    try {
      result = run({ asOf: state.asOf, orders, order });
    } catch (error) {
      state.actions.push({ tool, input: {}, ok: false });
      await files.writeJSON(statePath, state);
      throw error;
    }
  }
  const ok = !("error" in result);
  state.actions.push({ tool, input: ok ? input : {}, ok });
  await files.writeJSON(statePath, state);
  return { ...result, ...staff };
}
