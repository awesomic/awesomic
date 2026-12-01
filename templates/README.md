# Full-page templates corpus

Source-controlled seed corpus for the RAG retrieval feature (Feature 16).
Walked by `worker-engine/src/jobs/ingest-repo-templates.ts` on demand and
embedded into `template_embeddings` for cosine search at run time.

## Author contract

Each template lives in its own subdirectory at the repo root:

```
templates/<slug>/
├── meta.json       # required — see schema below
├── descriptor.md   # required — embedded text (intent, audience, structure)
└── template.html   # required — artifact body (NOT embedded)
```

### meta.json schema

```jsonc
{
  "slug":        "kebab-case-id",            // required, unique within source='repo'
  "name":        "Human-readable name",      // required
  "kind":        "landing | dashboard | pricing | portfolio | other",
  "tags":        ["crm", "saas", ...],
  "description": "One-line summary."         // optional
}
```

Zod-validated at ingest time. Bad `meta.json` → that slug is skipped + warned;
the rest of the pass continues.

### descriptor.md

The embedded text. This is what cosine retrieval matches against — keep it
short, intent-rich, and free of HTML clutter. Aim for ≤ 1500 tokens.

Suggested structure:

```md
**Audience:** who this template is for
**Use case:** the one-sentence problem it solves
**Structure:** the layout family (hero → features → pricing → CTA, etc.)
**Customization hints:** copy / brand-token bits a customizer should swap first
**Keywords:** comma-separated terms that real briefs are likely to use
```

### template.html

The artifact body. The customizer role rewrites this freely (free-form rewrite
mode). It can be HTML/CSS-complete or skeletal — whatever the design
team wants to ship as the seed.

## Trust boundary

Even though repo content is author-reviewed at PR time, descriptor text is
sanitized via `sanitizeTemplateContent()` before embedding. This is the same
helper that processes templates derived from user content, so there is one trust
boundary, not two. Author-reviewed content rarely trips
the sanitizer; if it does, it's a smell — re-word the descriptor.

## Idempotency

Ingest is idempotent on `content_hash = sha256(template.html + descriptor.md)`.
Editing only `meta.json` will refresh the row but skip the embedding API call;
editing `descriptor.md` triggers a re-embed.

## Manual ingest

```bash
cd worker-engine && bun run rag:ingest
```

This is the only ingest entry point. The daily CI cron that once wrapped it was
gated behind a repository variable that was never set, so it never ran and was
removed.
