# pi-web-search

A small Pi web-search extension with this fallback order:

```text
Monid (free TinyFish endpoint) → keyless Firecrawl → Exa
```

## Install

```bash
pi install git:github.com/Yeshwanthyk/pi-web-search
```

## Credentials

Monid and Exa read credentials at runtime:

```bash
export MONID_API_KEY="..."
export EXA_API_KEY="..."
```

The extension also reads these variables from `~/.env`. Firecrawl uses its keyless search endpoint and does not require `FIRECRAWL_API_KEY`.

## Usage

```ts
web_search({ query: "Pi coding agent GitHub" })
web_search({ query: "...", provider: "monid" })
web_search({ query: "...", provider: "firecrawl" })
web_search({ query: "...", provider: "exa" })
```

The provider override is useful for diagnostics; `auto` (the default) uses the fallback chain.
