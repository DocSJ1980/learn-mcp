# Sample sales policies

Two sets of short sales policies, one numbered rule per line, written for this
step's search by meaning. `pnpm embed` splits each file into one passage per
rule (the rule's number is its line in citations), embeds them and loads them
into the demo company of each tenant database:

- `shared/` goes to the shared database's demo company: the template for
  companies on the shared plan.
- `enterprise/` goes to each dedicated (enterprise) database's demo company:
  the template for companies on the enterprise plan. Its discount limit is
  lower (10% instead of 15%), so the same question gets each company's own rule.

Demo sign-ups copy their template with the embeddings, so a new company can
search its policies at once. The file name is the document id; the first
heading is the title. These are sample policies written for this bootcamp.
