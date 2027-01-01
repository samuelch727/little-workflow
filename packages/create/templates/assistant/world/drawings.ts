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

/** Draws what the function gives that notifies people. */
export const stockPage = `<script>
const [turn, setTurn] = useState(0)
useEffect(() => {
  const timer = setInterval(() => setTurn((turn) => turn + 1), 300000)
  return () => clearInterval(timer)
}, [])
const { data, error } = useQuery("run", { function: "fn_000000000000", turn })
</script>

{error && <Callout tone="warning">{error}</Callout>}
{!data && !error && <Skeleton height={320} />}

<script>
const models = [...(data?.answer.models ?? [])].sort((a, b) => a.inStock / a.full - b.inStock / b.full)
const low = models.filter((model) => model.inStock < 10)
</script>

{low.length > 0 && <Callout tone="warning">Fewer than 10 left: {low.map((model) => model.model).join(", ")}</Callout>}

{data && <Stack gap="lg">
  <Grid columns={4}>
    {models.map((model) => <Stat label={model.model} value={model.inStock} change={"of " + model.full} tone={model.inStock < 10 ? "warning" : "neutral"} />)}
  </Grid>
  <Card title="How full the shelves are">
    <Stack>
      {models.map((model) => <Progress label={model.model} value={Math.round(model.inStock / model.full * 100)} tone={model.inStock < 10 ? "warning" : "neutral"} />)}
    </Stack>
  </Card>
</Stack>}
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

/** A small 3D game. A real model writes a longer one. */
export const bikeGame = `<Frame height={480} label="Parcel run">
<style>
body { overflow: hidden; touch-action: none; font: 600 15px system-ui; color: #14213d }
canvas { display: block }
#score { position: fixed; top: 14px; left: 16px; font-size: 22px }
#words { position: fixed; inset: 0; display: grid; place-items: start center; padding-top: 9vh; text-align: center; background: rgb(255 255 255 / 45%) }
#words[hidden] { display: none }
#words b { display: block; font-size: 30px }
</style>
<div id="score">0</div>
<div id="words"><p><b>Parcel run</b>Collect the parcels and mind the cones.<br>Arrow keys, or press left and right.<br><br>Press to start</p></div>
<script type="module">
import * as THREE from "three"

const renderer = new THREE.WebGLRenderer({ antialias: true })
renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
renderer.shadowMap.enabled = true
document.body.append(renderer.domElement)
const scene = new THREE.Scene()
scene.background = new THREE.Color("#bfe3f5")
scene.fog = new THREE.Fog("#bfe3f5", 25, 70)
const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100)
scene.add(new THREE.HemisphereLight("#ffffff", "#7fa65a", 2))
const sun = new THREE.DirectionalLight("#fff3d6", 2.5)
sun.position.set(6, 12, 4)
sun.castShadow = true
Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12 })
scene.add(sun)

const shape = (geometry, color, x = 0, y = 0, z = 0) => {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, roughness: 0.7 }))
  mesh.position.set(x, y, z)
  mesh.castShadow = mesh.receiveShadow = true
  return mesh
}
const group = (...parts) => new THREE.Group().add(...parts)
const grass = shape(new THREE.BoxGeometry(120, 0.1, 140), "#8fc267", 0, -0.11, -40)
const road = shape(new THREE.BoxGeometry(7.5, 0.1, 140), "#5b6270", 0, -0.05, -40)
scene.add(grass, road)

const wheel = (z) => shape(new THREE.TorusGeometry(0.42, 0.07, 10, 28).rotateY(Math.PI / 2), "#1d1d22", 0, 0.48, z)
const wheels = [wheel(-0.7), wheel(0.7)]
const bike = group(...wheels,
  shape(new THREE.BoxGeometry(0.1, 0.1, 1.2), "#6c47d8", 0, 0.85, 0),
  shape(new THREE.BoxGeometry(0.7, 0.08, 0.08), "#1d1d22", 0, 1.2, -0.6),
  shape(new THREE.BoxGeometry(0.1, 0.5, 0.1), "#6c47d8", 0, 1, -0.6),
  shape(new THREE.CapsuleGeometry(0.22, 0.5), "#d1781f", 0, 1.5, 0.15),
  shape(new THREE.SphereGeometry(0.2), "#f1c9a5", 0, 2.1, 0.05),
  shape(new THREE.SphereGeometry(0.23, 20, 10, 0, 7, 0, 1.6), "#0f9b8e", 0, 2.14, 0.05))
scene.add(bike)

const parcel = () => group(shape(new THREE.BoxGeometry(0.8, 0.8, 0.8), "#c98b4b", 0, 0.6), shape(new THREE.BoxGeometry(0.82, 0.82, 0.16), "#f4e2c0", 0, 0.6))
const cone = () => group(shape(new THREE.ConeGeometry(0.4, 1.1, 20), "#f0642f", 0, 0.55), shape(new THREE.BoxGeometry(0.9, 0.08, 0.9), "#f0642f", 0, 0.04))
const tree = () => group(shape(new THREE.CylinderGeometry(0.15, 0.2, 1), "#7a5230", 0, 0.5), shape(new THREE.ConeGeometry(1.1, 2.6, 8), "#3f8f4f", 0, 2.2))
const things = []
const put = (make, kind, x, z) => { const thing = make(); thing.position.set(x, 0, z); things.push({ thing, kind }); scene.add(thing) }
for (let i = 0; i < 26; i++) put(tree, "tree", (i % 2 ? 1 : -1) * (5.5 + Math.random() * 9), -i * 3)
for (let i = 0; i < 9; i++) put(i % 3 ? parcel : cone, i % 3 ? "parcel" : "cone", [-2.4, 0, 2.4][Math.floor(Math.random() * 3)], -20 - i * 8)

const words = document.querySelector("#words")
let lane = 0, score = 0, speed = 0, last = 0
const start = () => { words.hidden = true; score = 0; speed = 12; for (const { thing, kind } of things) if (kind !== "tree") thing.position.z -= 25 }
const steer = (way) => { if (words.hidden) lane = Math.max(-1, Math.min(1, lane + way)); else start() }
addEventListener("keydown", ({ key }) => { if (key === "ArrowLeft") steer(-1); else if (key === "ArrowRight") steer(1); else if (key === " " || key === "Enter") steer(0) })
addEventListener("pointerdown", ({ clientX }) => steer(clientX < innerWidth / 2 ? -1 : 1))

const fit = () => {
  renderer.setSize(innerWidth, innerHeight)
  camera.aspect = innerWidth / innerHeight
  camera.updateProjectionMatrix()
}
addEventListener("resize", fit)
fit()
renderer.setAnimationLoop((time) => {
  const step = Math.min(0.05, (time - last) / 1000)
  last = time
  const pace = words.hidden ? speed : 5
  bike.position.x += (lane * 2.4 - bike.position.x) * Math.min(1, step * 10)
  bike.rotation.z = (bike.position.x - lane * 2.4) * 0.18
  for (const each of wheels) each.rotation.x -= pace * step * 2
  for (const { thing, kind } of things) {
    thing.position.z += pace * step
    if (kind === "parcel") thing.rotation.y = time / 700
    if (thing.position.z > 6) {
      thing.position.z -= kind === "tree" ? 78 : 72
      thing.visible = true
      if (kind !== "tree") thing.position.x = [-2.4, 0, 2.4][Math.floor(Math.random() * 3)]
    }
    if (!words.hidden || kind === "tree" || !thing.visible || thing.position.distanceTo(bike.position) > 1.1) continue
    if (kind === "parcel") { thing.visible = false; score++; speed += 0.5 }
    else { words.hidden = false; words.firstChild.innerHTML = "<b>" + score + (score === 1 ? " parcel" : " parcels") + "</b>Press to ride again" }
  }
  document.querySelector("#score").textContent = score
  camera.position.set(bike.position.x * 0.5, 3.6, 6)
  camera.lookAt(bike.position.x * 0.7, 1, -5)
  renderer.render(scene, camera)
})
</script>
</Frame>`;

/** Where the customers live. */
export const customerMap = `<script>
const { data, error } = useQuery("orders", { kind: "sale", from: "2026-11-02" })
const cities = { Amsterdam: [52.3728, 4.8936], Copenhagen: [55.6761, 12.5683], Ghent: [51.0543, 3.7174], Hamburg: [53.5511, 9.9937], Utrecht: [52.0907, 5.1214] }
const bikes = (city) => (data?.orders ?? []).filter((order) => order.city === city).reduce((sum, order) => sum + order.quantity, 0)
</script>

{error && "The orders could not be loaded."}
{!data && !error && <Skeleton height={420} />}

{data && <Map label="Bikes sold by city" height={420} places={Object.entries(cities).map(([city, [lat, lng]]) => ({ id: city, lat, lng, label: city + ": " + bikes(city), description: bikes(city) + " bikes since 2 November" }))} />}
`;
