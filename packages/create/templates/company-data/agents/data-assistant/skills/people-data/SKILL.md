---
name: people-data
description: Read Pebble Bikes headcount, directory, leave, and payroll aggregates.
---

Use query_people with a table and its metric. Team IDs are office and field.

- staff holds the fictional directory. headcount returns people. directory returns id, name, email and team when available to the signed-in person.
- leave has staff ID and recorded leave days. leave_days sums the days. A manager's results cover their own team only, so for "my team" leave out the team filter and read it from the scope.
- pay has staff ID and annual pay in USD. annual_pay returns only group totals.
- teams supplies team names. Set filters.team for a single team or groupBy to team for one result per team.
- Aggregate rows have label and value. A denied tool response has no rows.

For office headcount, use `{"table":"staff","metric":"headcount","filters":{"team":"office"}}`.
For leave totals by team, use `{"table":"leave","metric":"leave_days","groupBy":"team"}`.
