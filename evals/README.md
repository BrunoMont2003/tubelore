# Evals

Measures retrieval and answer quality of a workspace, so the numbers in the project README are
reproducible. Targets come from `docs/02-product.md` (recall@8 ≥ 0.85, faithfulness ≥ 0.9,
citation validity 100%).

## Entrypoint

`evals/` has no `pyproject.toml`; the package `tubelore_evals` is run from this directory with the
already-installed workspace packages (`tubelore_core`, `tubelore_brain`, `litellm`, `typer`):

```bash
cd evals
uv run python -m tubelore_evals --help
```

Settings (DB URL, `LLM_MODEL`, embedding model, provider keys such as `GROQ_API_KEY`) are read by
`tubelore_core.config.Settings` from the environment or the repo's dotenv file.

## 1. Generate a golden set

```bash
uv run python -m tubelore_evals generate --workspace <workspace-id> --dataset phase1 \
  --per-channel 50 --seed 0 --delay 2 --retries 4
```

- Samples chunks per channel (`sources.youtube_ref`) deterministically from `--seed`, spread across
  videos (one chunk per video before any video repeats), skipping chunks under 60 words.
- Asks the LLM (`--model`, default `LLM_MODEL`, via the shared `tubelore_brain.llm` layer: any LiteLLM id, or `cli:claude` to use your local Claude Code subscription (personal use only); 429s from both are retried) for ONE specific factual question that
  only that chunk answers. The prompt contains the chunk text and the requested language, nothing
  else (no title, channel or id).
- Per channel ~70% of the questions are in the chunk's language and ~30% in the other (es↔en),
  which makes them cross-lingual.
- `--delay` waits before each LLM call; a 429 is retried with exponential backoff
  (2 s, 4 s, ... up to `--retries`).
- Writes `datasets/<name>.jsonl`, one item per line:

```json
{"id": "jmzunzu-001", "question": "...", "question_lang": "es", "source_channel": "@JMZunzu",
 "expected_video_id": "<youtube id>", "expected_start_s": 51.2, "expected_end_s": 109.8,
 "kind": "synthetic", "notes": "chunk <uuid>"}
```

`kind` is `synthetic` or `manual`. Loading validates every line (fields, languages, time range,
duplicate ids) and reports the offending line number.

## 2. Run

```bash
# retrieval only: no LLM, no key needed
uv run python -m tubelore_evals run --workspace <workspace-id> --dataset phase1

# plus answer metrics: needs the LLM key
uv run python -m tubelore_evals run --workspace <workspace-id> --dataset phase1 --answers \
  --judge-model groq/llama-3.3-70b-versatile --delay 2
```

Writes `reports/<dataset>-<UTC timestamp>.json` (config + per-item details, including retrieved
chunks and answers) and `.md` (summary table, also printed). The config records workspace,
dataset, item count, embedding model, LLM and judge models, `k`, `pool` and date.

## Metrics

Retrieval (`hybrid_search` directly, top `k`, default 8):

| Metric | Definition |
| --- | --- |
| hit@k, k ∈ {1, 3, 8} | The expected video is among the top-k retrieved chunks. |
| chunk-hit@8 | A top-8 chunk of the expected video overlaps `[expected_start_s, expected_end_s]` (closed intervals). |
| MRR | Mean of 1/rank of the first retrieved chunk from the expected video (0 if none). |

Reported overall and split into same-language vs cross-lingual. An item is cross-lingual when
`question_lang` differs from the expected video's language. If that video is not in the DB its
language is unknown and the item counts as same-language.

Answers (`--answers`; `stream_answer` in-process, real LLM):

| Metric | Definition |
| --- | --- |
| citation validity | emitted citations / (emitted + dropped), pooled over all items. |
| citation hit | Share of items with a citation on the expected video whose `start_s` is within 30 s of the expected range. |
| answer rate | Share of items not answered with "no information": no verified citation plus refusal wording (es/en), or an empty answer. |
| faithfulness | Share of judged items the LLM judge marks faithful. The judge sees question, retrieved context and answer and returns `{"faithful": bool, "reason": str}`. Only answered items are judged; unparsable or failed judge calls are recorded and excluded (see `judged`). |

## Caveats

- Synthetic questions are written from the chunk itself, so they share its vocabulary and favor
  lexical overlap (the full-text half of the hybrid search). Expect optimistic numbers; the
  cross-lingual split is the less biased signal. Add a **manual** subset (`"kind": "manual"`,
  questions a real user would ask) before publishing headline figures.
- The LLM judge and the answering model may be the same model; a different `--judge-model` is
  stronger evidence.
- A question can be answered by chunks other than the expected one (repeated topics), so hit@k can
  undercount.

## Tests

```bash
DATABASE_URL_TEST=postgresql://tubelore:tubelore@localhost:54329/tubelore_test uv run pytest evals -q
```

Offline: fake LLMs and `FakeEmbedder`; DB tests are skipped without `DATABASE_URL_TEST`.
