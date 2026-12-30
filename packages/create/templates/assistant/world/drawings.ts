// What the stand-in model draws. A real model writes such a program itself, for what the person asked.
// The controls come before the calculations, so that something is there while the rest is written.

/** The sales of each week, by bike. `withoutRefunds` is for an assistant that leaves refunds out. */
export const weeklySales = ({ withoutRefunds }: { withoutRefunds: boolean }) => `<script>
const [unit, setUnit] = useState("Bikes")
const { data, error } = useQuery("orders", { kind: "sale", from: "2026-11-02" })
</script>

<ToggleGroup options={["Bikes", "Euros"]} value={unit} onChange={setUnit} />

{error && \`The sales could not be loaded: \${error}\`}
{!data && !error && <Skeleton height={320} />}

<script>
const sold = (data?.orders ?? [])${withoutRefunds ? '.filter((order) => order.status !== "refunded")' : ""}
const amount = (order) => unit === "Bikes" ? order.quantity : order.totalEur
const sum = (orders) => orders.reduce((total, order) => total + amount(order), 0)
const words = (number) => unit === "Bikes" ? number.toLocaleString("en-GB") : "€" + Math.round(number).toLocaleString("en-GB")
const monday = (date) => {
  const day = new Date(date)
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7)
  return day.toISOString().slice(0, 10)
}
const models = [...new Set(sold.map((order) => order.model))].sort()
const weeks = [...new Set(sold.map((order) => monday(order.date)))].sort().map((start) => {
  const orders = sold.filter((order) => monday(order.date) === start)
  const week = { week: new Date(start).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }), total: sum(orders) }
  for (const model of models) week[model] = sum(orders.filter((order) => order.model === model))
  return week
})
const now = weeks.at(-1)?.total ?? 0
const before = weeks.at(-2)?.total ?? 0
const change = before ? Math.round((now / before - 1) * 100) : 0
const best = models.map((model) => ({ model, total: sum(sold.filter((order) => order.model === model)) })).sort((a, b) => b.total - a.total)[0]
</script>

{data && <Grid columns={3}>
  <Stat label="This week" value={words(now)} change={(change < 0 ? "" : "+") + change + "% on last week"} trend={change < 0 ? "down" : "up"} tone={change < 0 ? "danger" : "success"} />
  <Stat label="Since 2 November" value={words(sum(sold))} />
  <Stat label="Sold most" value={best?.model ?? ""} change={words(best?.total ?? 0)} />
</Grid>}

{data && <BarChart label="Sales by week" data={weeks} category="week" series={models} stacked prefix={unit === "Euros" ? "€" : ""} />}
`;

/** What "Change my page" adds to it. */
export const byCity = {
  find: "stacked prefix={unit === \"Euros\" ? \"€\" : \"\"} />}",
  replace: `stacked prefix={unit === "Euros" ? "€" : ""} />}

{data && <Table
  columns={[{ key: "city", label: "City" }, { key: "total", label: unit === "Bikes" ? "Bikes" : "Sales", align: "right" }, { key: "share", label: "Share", align: "right" }]}
  rows={[...new Set(sold.map((order) => order.city))].map((city) => ({ city, amount: sum(sold.filter((order) => order.city === city)) }))
    .sort((a, b) => b.amount - a.amount).map(({ city, amount }) => ({ city, total: words(amount), share: Math.round(amount / sum(sold) * 100) + "%" }))}
/>}`,
};

/** How many bikes to order, for as many weeks as the person wants to cover. */
export const orderPlan = `<script>
const [weeks, setWeeks] = useState(4)
const stock = useQuery("stock", {})
const sales = useQuery("orders", { kind: "sale", from: "2026-11-30" })
const ready = stock.data && sales.data
</script>

<Slider label="Cover the next" suffix=" weeks" value={weeks} onChange={setWeeks} min={1} max={8} />

{(stock.error || sales.error) && "The numbers could not be loaded."}
{!ready && <Skeleton lines={6} />}

<script>
const rows = !ready ? [] : stock.data.models.map(({ model, inStock, full, priceEur }) => {
  const sold = sales.data.orders.filter((order) => order.model === model).reduce((sum, order) => sum + order.quantity, 0) / 4
  const order = Math.max(0, Math.min(full, Math.ceil(sold * weeks)) - inStock)
  return { model, inStock, sold: sold.toFixed(1), order, lasts: sold ? Math.floor(inStock / sold * 7) : 99, value: order * priceEur }
})
const first = [...rows].sort((a, b) => a.lasts - b.lasts)[0]
</script>

{ready && <Grid columns={3}>
  <Stat label="Bikes to order" value={rows.reduce((sum, row) => sum + row.order, 0)} />
  <Stat label="Worth in the shop" value={"€" + rows.reduce((sum, row) => sum + row.value, 0).toLocaleString("en-GB")} />
  <Stat label="Runs out first" value={first.model} change={"in " + first.lasts + " days"} tone="warning" />
</Grid>}

{ready && <Table
  columns={[{ key: "model", label: "Bike" }, { key: "inStock", label: "In stock", align: "right" }, { key: "sold", label: "Sold a week", align: "right" }, { key: "order", label: "Order", align: "right" }]}
  rows={rows}
/>}
`;

/** Draws what the function of the live-pages skill keeps. */
export const historyPage = `<script>
const [time, setTime] = useState("Day")
const [turn, setTurn] = useState(0)
useEffect(() => {
  const timer = setInterval(() => setTurn((turn) => turn + 1), 60000)
  return () => clearInterval(timer)
}, [])
const { data, error } = useQuery("run", { function: "fn_000000000000", input: { hours: { Day: 24, Week: 168, Month: 720 }[time] }, turn })
</script>

<Stack direction="row" justify="between" align="center" wrap>
  <ToggleGroup options={["Day", "Week", "Month"]} value={time} onChange={setTime} />
  {data?.answer.since && <Text size="sm" tone="muted">Since {new Date(data.answer.since).toLocaleString("en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}</Text>}
</Stack>

{error && <Callout tone="warning">{error}</Callout>}
{!data && !error && <Skeleton height={320} />}

<script>
const servers = data?.answer.servers ?? []
const words = time === "Day" ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }
const speed = [], waiting = []
for (const at of [...new Set((data?.answer.points ?? []).map((point) => point.at))]) {
  const here = data.answer.points.filter((point) => point.at === at)
  const label = new Date(at).toLocaleString("en-GB", words)
  speed.push({ time: label, ...Object.fromEntries(here.map((point) => [point.server, Math.round(point.perSecond ?? 0)])) })
  waiting.push({ time: label, ...Object.fromEntries(here.map((point) => [point.server, point.waiting])) })
}
</script>

{speed.length > 0 && <Stack gap="lg">
  ### Tokens per second

  <AreaChart label="Tokens per second" data={speed} category="time" series={servers.map((server) => server.name)} stacked />

  ### Most requests that waited

  <LineChart label="Most requests that waited" data={waiting} category="time" series={servers.map((server) => server.name)} />
</Stack>}
`;
