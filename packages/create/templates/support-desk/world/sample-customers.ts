export const sampleCustomers = [
  { id: "demo-ada", name: "Ada", orderId: "PB-3001" },
  { id: "demo-milo", name: "Milo", orderId: "PB-3002" },
  { id: "demo-tess", name: "Tess", orderId: "PB-3003" },
] as const;

export function sampleCustomer(id: unknown) {
  return sampleCustomers.find(customer => customer.id === id);
}
