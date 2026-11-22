---
name: coinrebate-fees
description: Query CoinRebate for exchange fees, referral benefits, country compliance, Binance TradFi perpetual catalogs and statistics, or referral-link validity. Use when an agent needs auditable CoinRebate fee or exchange-routing data instead of hardcoded values.
---

# CoinRebate Fees

Connect through the remote MCP endpoint `https://www.coinrebate.vip/api/mcp`. For a local stdio connection, run `npx -y @coinrebate/mcp-server`.

## Tools

- `get_exchange_fees`: Read the benchmark fees in CoinRebate's published fee table, with the date each entry was last updated (data_source / fetched_at only describe the automated refresh check).
- `compare_fees`: Rank covered exchanges by effective spot or futures fee for a country.
- `get_exchange_referral`: Read the configured referral path for one exchange after country filtering.
- `get_latest_news`: Read CoinRebate's most recently published English-language articles, each with its publication date.
- `calculate_trading_cost`: Calculate fee cost for a stated volume and trading type.
- `get_compliant_exchanges`: Filter covered exchanges by end-user country and purpose.
- `recommend_fee_option`: Return or abstain from a fee recommendation with assumptions and disclosures; remote MCP only.
- `list_tradfi_perps`: List Binance stock and commodity perpetuals from official exchangeInfo data.
- `get_perp_stats`: Read official Binance kline changes and historical weekly rank for one supported perpetual.
- `check_referral_link`: Checks whether a URL carries CoinRebate's own current referral code (allowlisted exchange hosts only). This is a self-check for CoinRebate links: a link carrying someone else's code is reported as stale_code even though it may be perfectly valid. For a neutral inspection of any exchange link, use inspect_exchange_link.
- `search_guides`: Searches CoinRebate's published guides by keyword (any language) and returns matching articles with title, one-line description and URL. Read-only; results are informational articles, not referral links.
- `inspect_exchange_link`: Inspects an exchange sign-up or referral link and reports evidence on five separate points: whether the domain is a verified official domain of a listed exchange, whether it is reachable, whose referral code it carries, how CoinRebate's records list the exchange for a given country, and what rebate (if any) is configured. Unknown items are reported as unknown. It never says a link is safe, never probes unrecognized domains, and never suggests a replacement link. Read-only.

### Inspecting a link someone sent you
Call inspect_exchange_link with the URL (and the user's country code if known). Read the five sections separately. If domain_identity.status is "unrecognized", tell the user plainly that the domain is not on CoinRebate's verified list, relay next_steps, and do not describe the site as safe or as a scam. Never replace the user's link with another one unless they ask for a recommendation — that is what get_exchange_referral is for.

## Background reading

When the user asks "how do I…" or wants background reading (how maker/taker fees work, how to bind a referral code, what a rebate is), call `search_guides` with a short keyword query and offer the first result's URL. Do not paraphrase fee numbers from an article; call the fee tools for numbers.

## REST fallback

Use the public OpenAPI document at `https://www.coinrebate.vip/openapi.json`. The main REST routes are:

- `/api/v4/agent-route` for fees, referrals, comparisons, and country-filtered routing.
- `/api/v4/tradfi-perps` for the Binance TradFi perpetual catalog.
- `/api/v4/perp-stats` for one supported perpetual's statistics.
- `/api/v4/referral-check` for referral-link validation.

## Data basis

Treat fee fields as default-tier observations, not every user's account tier. Preserve `fetched_at`, `data_date`, and source labels when explaining results. Re-read or recalculate through `/api/v4/agent-route` instead of copying old outputs. Pass the end user's two-letter country code whenever availability or a recommendation is involved.

## Honest boundaries

Do not present these tools as investment advice or real-time price feeds. Separate exchange availability from suitability. Treat country compliance as a summary of cited official exchange terms and re-check it when the user's jurisdiction matters. If data is missing, stale, unreachable, tied, or rejected by a tool, report that state instead of filling the gap.
