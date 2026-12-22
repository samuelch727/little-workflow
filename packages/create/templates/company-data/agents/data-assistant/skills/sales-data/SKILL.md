---
name: sales-data
description: Read orders, units sold and sales revenue at Pebble Bikes.
---

Use query_sales on orders. Orders have date (ISO calendar date), region, product, units (bikes) and revenueUsd (USD). Products are city and trail. Regions are north and south. The records are frozen as of the date reported in each query result.

Use filters.from and filters.through for inclusive date bounds. Filter by product or region. Choose groupBy month, region, product or total. Returned rows have label and value. Shown dates and scope come from the result. A denied response has no rows. A manager's results cover their own region only, so for "my region" leave out the region filter and read it from the scope.

For North's units, use `{"table":"orders","metric":"units","filters":{"region":"north"}}`.
For monthly revenue during June, use `{"table":"orders","metric":"revenueUsd","filters":{"from":"2025-06-01","through":"2025-06-30"},"groupBy":"month"}`.
