# Eval results

Server `https://learn-mcp-step-17.reddotsesports.workers.dev/mcp`, model `deepseek-v4.1-flash`, run 2026-12-12T20:12:21.122Z.

### Part 1, choice only (30 prompts): 30 of 30 passed

| # | Prompt | Expected | Chosen | Tool | Args | Widget | Note |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Show me our latest orders. | list_orders | list_orders | ✅ | ✅ | ✅ |  |
| 2 | Can you pull up every order we got between 1 and 15 March 2025? | list_orders | list_orders | ✅ | ✅ | ✅ |  |
| 3 | Chart our sales month by month. | get_sales_summary | get_sales_summary | ✅ | ✅ | ✅ |  |
| 4 | Plot which products bring in the most money. | get_sales_summary | get_sales_summary | ✅ | ✅ | ✅ |  |
| 5 | Who is our best customer? | answer_business_question | answer_business_question | ✅ | ✅ | ✅ |  |
| 6 | What's our average order value? | answer_business_question | answer_business_question | ✅ | ✅ | ✅ |  |
| 7 | Which products are hardly selling? | answer_business_question | answer_business_question | ✅ | ✅ | ✅ |  |
| 8 | Which customers haven't ordered anything for a while? I want to call them. | answer_business_question | answer_business_question | ✅ | ✅ | ✅ |  |
| 9 | I need to put in a new order. | open_order_form | open_order_form | ✅ | ✅ | ✅ |  |
| 10 | Record this sale: customer id 3 bought 5 units of product id 7 today. | create_order | create_order | ✅ | ✅ | ✅ |  |
| 11 | Start an order for customer id 4 with 2 units of product id 9. I'll add more in a minute. | add_to_draft | add_to_draft | ✅ | ✅ | ✅ |  |
| 12 | What's on the order I'm putting together? | view_draft | view_draft | ✅ | ✅ | ✅ |  |
| 13 | Scrap the order I was building, the customer changed their mind. | clear_draft | clear_draft | ✅ | ✅ | ✅ |  |
| 14 | Am I allowed to give a brand-new customer 20% off their first order? | search_sales_policy | search_sales_policy | ✅ | ✅ | ✅ |  |
| 15 | A customer wants to return a damaged carton. What do our rules say? | search_sales_policy | search_sales_policy | ✅ | ✅ | ✅ |  |
| 16 | A shop owner is asking for something to clean floors with. What do we sell? | find_products | find_products | ✅ | ✅ | ✅ |  |
| 17 | What is product SR-1004? | find_products or look_up_ids | find_products | ✅ | ✅ | ✅ |  |
| 18 | Anything new since this morning? Did any orders come in? | list_recent_events | list_recent_events | ✅ | ✅ | ✅ |  |
| 19 | Have we hit this month's sales target yet? | get_company_settings or get_sales_summary or list_recent_events | list_recent_events | ✅ | ✅ | ✅ |  |
| 20 | Make me a sales report for 2025. | generate_sales_report | generate_sales_report | ✅ | ✅ | ✅ |  |
| 21 | Is my latest sales report ready yet? | get_report_status | get_report_status | ✅ | ✅ | ✅ |  |
| 22 | Who has access to our company here? | list_company_members | list_company_members | ✅ | ✅ | ✅ |  |
| 23 | Which companies am I part of on Stockroom? | list_my_companies | list_my_companies | ✅ | ✅ | ✅ |  |
| 24 | What currency are our reports in, and when does our fiscal year start? | get_company_settings | get_company_settings | ✅ | ✅ | ✅ |  |
| 25 | Set our large-sale threshold to 500,000 rupees. | update_company_settings | update_company_settings | ✅ | ✅ | ✅ |  |
| 26 | Add sara@example.com to the company as a normal member. | invite_member | invite_member | ✅ | ✅ | ✅ |  |
| 27 | How is our sales data organised? What tables are there? | describe_schema | describe_schema | ✅ | ✅ | ✅ |  |
| 28 | Publish the sales report that's waiting for approval. | get_report_status or approve_report | get_report_status | ✅ | ✅ | ✅ |  |
| 29 | Load these old orders please: | bulk_import_orders | bulk_import_orders | ✅ | ✅ | ✅ |  |
| 30 | How far along is my last order import? Any rows fail? | get_import_status | get_import_status | ✅ | ✅ | ✅ |  |

### Part 2, live: tools really run on the server (8 read-only prompts): 8 of 8 passed

| # | Prompt | Expected | Chosen | Tool | Args | Note |
| --- | --- | --- | --- | --- | --- | --- |
| 5 | Who is our best customer? | answer_business_question | answer_business_question | ✅ | ✅ |  |
| 6 | What's our average order value? | answer_business_question | answer_business_question | ✅ | ✅ |  |
| 14 | Am I allowed to give a brand-new customer 20% off their first order? | search_sales_policy | search_sales_policy | ✅ | ✅ |  |
| 18 | Anything new since this morning? Did any orders come in? | list_recent_events | list_recent_events | ✅ | ✅ |  |
| 22 | Who has access to our company here? | list_company_members | list_company_members | ✅ | ✅ |  |
| 23 | Which companies am I part of on Stockroom? | list_my_companies | list_my_companies | ✅ | ✅ |  |
| 24 | What currency are our reports in, and when does our fiscal year start? | get_company_settings | get_company_settings | ✅ | ✅ |  |
| 27 | How is our sales data organised? What tables are there? | describe_schema | describe_schema | ✅ | ✅ |  |

Tokens: 438021 input, 3730 output (Ollama Cloud plan usage, no per-token bill).
