---
name: sales-numbers
description: How Pebble Bikes counts sales. Read it before you add up bikes or money.
---

- A sale is an order from a customer. An order placed with a supplier is a purchase and never counts as a sale.
- A sale belongs to the day it was ordered, not the day it was sent.
- A week runs from Monday through Sunday. "This week" ends on `today` in the tool's answer.
- One order can hold several bikes. Bikes sold is the sum of `quantity`, not the number of orders.
- Money is the sum of `totalEur`. It is already the price for the whole order.

Ask `find_orders` for exactly the days you need, with `from` and `through`. Say which days your number covers.
