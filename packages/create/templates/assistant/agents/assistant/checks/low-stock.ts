import type { TriggerCheck } from "@little-stack/harness";

type Stock = { models: { model: string; inStock: number }[] };

/** Fires when a bike drops below `below`. A check only reads, and it runs without the model. */
const check: TriggerCheck<{ below: number }> = async ({ tools, args }) => {
  const { models } = await tools.stock_levels({}) as Stock;
  const low = models.filter(({ inStock }) => inStock < args.below).map(({ model, inStock }) => ({ model, inStock }));
  return { fire: low.length > 0, data: { low } };
};

export default check;
