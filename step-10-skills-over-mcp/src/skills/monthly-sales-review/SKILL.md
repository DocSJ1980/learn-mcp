---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company, with a sales chart, the large orders, progress against the company's targets, and recommendations. Use it when the user asks for a monthly review, a month-end report, or how a month went.
metadata:
  version: "1.0.0"
---

# Monthly sales review

## 1. Settle the month
Review the month the user names. If they name none, use the latest month that has orders: call get_sales_summary with group_by "month" and take the newest row. Say which month you are reviewing.

## 2. Read the company's own rules
- Load the company-playbook skill (skill://company-playbook/SKILL.md) for sales targets, product terms and sign-off steps. If you can't load it, say the review has no company targets.
- Call get_company_settings for the sales threshold (orders at or above it are large) and the fiscal year start.

## 3. Pull the numbers
1. get_sales_summary, group_by "month", from the first day of the month three months earlier to the last day of the review month. This shows the chart of the trend.
2. get_sales_summary, group_by "product", for the review month only.
3. get_sales_summary, group_by "customer", for the review month only.
4. list_orders for the review month only, to show the orders table. Follow next_cursor only if you need to find large orders and there are more pages.

Use only figures the tools return. Totals come from get_sales_summary: don't add up order rows yourself.

## 4. Screens
The chart and the table appear on screen in apps that support them. Don't redraw their rows as text. Where no screen appears, give the monthly trend and the top three products and customers in a short list.

## 5. Write the review
Keep it under 250 words, in this order:
1. **Headline:** the month's revenue (PKR), orders and units, and the change from the month before.
2. **Against targets:** each target in the company playbook, met or missed, and by how much. Leave this out if there are none.
3. **What moved:** the top products and customers, and anything that fell sharply.
4. **Large orders:** those at or above the sales threshold.
5. **Recommendations:** two or three, each tied to a figure above and consistent with the company's product terms. If one involves a discount, credit or a return, check it with search_sales_policy first and cite the rule as 'Title, line N'.
6. **Sign-off:** list the playbook's sign-off steps as things the user still has to do. Never claim a step is done and never perform one yourself.

Do not record orders or change settings during a review.
