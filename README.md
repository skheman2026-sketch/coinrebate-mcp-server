[![CoinRebate MCP](https://glama.ai/mcp/servers/skheman2026-sketch/coinrebate-mcp-server/badge)](https://glama.ai/mcp/connectors/com.halffee/coinrebate)

# @coinrebate/mcp-server

> **Read-only MCP server and CLI for crypto exchange trading fees, referral discounts and country availability.**

Give your AI agent the published trading fees of Binance, OKX, Bybit, Bitget, Gate.io, Hyperliquid, Aster and the other platforms CoinRebate covers, the fee after CoinRebate's referral discount (for new accounts only; the rate varies by platform and each platform's rules decide eligibility), and the country records CoinRebate keeps for each platform. No API key, no account.

[![npm](https://img.shields.io/npm/v/@coinrebate/mcp-server)](https://www.npmjs.com/package/@coinrebate/mcp-server)
[![License](https://img.shields.io/npm/l/@coinrebate/mcp-server)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-compatible-blue)](https://modelcontextprotocol.io/)

## What it is

Other crypto MCP servers (CCXT, exchange-specific ones) give you **market data**. CoinRebate gives your agent **each covered platform's published fees, the cost after the referral discount, and CoinRebate's signup link** — plus the referral code when the user's country is known.

CoinRebate takes part in the affiliate or referral programs of the platforms it lists and is not any of them. If a user signs up through CoinRebate's links, CoinRebate may earn a commission at no extra cost to the user. Every answer that carries a signup link or referral code says so next to it; only that link or code is marketing material. The discount applies only to a new account registered through the link, under that platform's own rules, and may not apply at higher VIP levels or to futures trading after a certain period.

What it is not:

- ❌ A custody or wallet service — it places no orders, holds no funds and never signs in to exchange accounts.
- ❌ An investment advisor — nothing it returns is investment advice.
- ❌ Available in every country — see [Privacy, logs and regions](#privacy-logs-and-regions).

## Requirements

- **Node.js 18 or later**, with npm / npx.
- **Outbound HTTPS access to `https://www.coinrebate.vip`.** Every tool reads CoinRebate's public REST API (OpenAPI v4.1) at call time; nothing is bundled offline. No API key is needed.
- An MCP client (Claude Desktop, Cursor, Cline, …) for the MCP server, or a terminal for the CLI.

## Install

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "coinrebate": {
      "command": "npx",
      "args": ["-y", "@coinrebate/mcp-server"]
    }
  }
}
```

### Cursor / Cline / any MCP client

Same `npx -y @coinrebate/mcp-server` command (stdio transport).

### LangChain / CrewAI / AutoGen

```python
from langchain_mcp_adapters import MCPClient
client = MCPClient(command="npx", args=["-y", "@coinrebate/mcp-server"])
```

### No install

The hosted endpoint `https://www.coinrebate.vip/api/mcp` (streamable HTTP) serves the same 11 tools plus `recommend_fee_option` (12 in total) without installing anything.

## Check that it works

1. `npx -y @coinrebate/mcp-server --version` prints the installed version (`2.5.3`).
2. `npx -y @coinrebate/mcp-server fees binance` prints Binance's spot and futures fees before and after the discount. If it fails, check that the machine can reach `https://www.coinrebate.vip` (or the `COINREBATE_API_URL` you set).
3. Restart your MCP client: it lists the 11 tools below. Ask "What are Binance's spot trading fees?" and it should call `get_exchange_fees`. To call the tools by hand instead, run `npx @modelcontextprotocol/inspector npx -y @coinrebate/mcp-server`.

## Three read-only examples

Each call only reads data; nothing is created, changed or sent to an exchange.

1. **Compare spot fees for a user in Brazil**
   - MCP: `compare_fees` with `{ "purpose": "spot", "country": "BR" }`
   - CLI: `coinrebate compare --purpose spot --country BR`
   - Returns the platforms CoinRebate lists for Brazil, lowest taker fee after the referral discount first, each with its signup link.
2. **Referral code and signup link for one exchange**
   - MCP: `get_exchange_referral` with `{ "exchange": "bybit", "country": "BR" }`
   - CLI: `coinrebate referral bybit --country BR`
   - Returns the code, the discount, the signup link and the fees before and after the discount. Without a country it returns the link but not the code.
3. **Fee on a monthly volume**
   - MCP: `calculate_trading_cost` with `{ "exchange": "binance", "volume": 50000, "type": "spot", "country": "BR" }`
   - CLI: `coinrebate cost binance --volume 50000 --type spot --country BR`
   - Returns the taker fee on $50,000 with and without the discount, the difference, and a yearly figure that assumes the volume is monthly.

## Command Line

Install once, then call only the tool you need. Human-readable output is the default; add
`--json` for scripts and agents.

```bash
npm i -g @coinrebate/mcp-server
coinrebate fees binance
coinrebate compare --purpose spot --country BR
coinrebate referral bybit --country BR
coinrebate cost binance --volume 100000 --type spot
coinrebate compliant --country US --purpose spot
```

Run `coinrebate <command> --help` for command-specific usage. The existing
`npx -y @coinrebate/mcp-server` command still starts the stdio MCP server.

## 11 Available Tools (v2.5.3)

| Tool | What it does |
|------|--------------|
| `get_exchange_fees` | Benchmark spot + futures fees from CoinRebate's published fee table (with the date each entry was last updated), plus the fees after the referral discount |
| `compare_fees` | Rank exchanges by lowest effective fee for spot/futures (with country compliance filter) |
| `get_exchange_referral` | Look up the referral code, fee discount and signup link CoinRebate lists for one exchange |
| `get_latest_news` | CoinRebate's latest English-language articles, each with its publication date (use as content source for your agent) |
| `calculate_trading_cost` | Estimate the taker-fee cost of a trading volume with and without the referral discount (yearly figure assumes the volume is monthly) |
| `get_compliant_exchanges` | Country-filtered exchange list, using the country records CoinRebate keeps for each platform |
| `list_tradfi_perps` | List Binance US, HK, KR, and CN stock plus commodity perpetuals from official exchangeInfo data |
| `get_perp_stats` | Read daily, weekly, 30-day, and historical weekly-rank statistics from official Binance klines |
| `check_referral_link` | Checks whether a URL carries CoinRebate's own current referral code (allowlisted exchange hosts only). This is a self-check for CoinRebate links: a link carrying someone else's code is reported as stale_code even though it may be perfectly valid. For a neutral inspection of any exchange link, use inspect_exchange_link. |
| `search_guides` | Searches CoinRebate's published guides by keyword (any language) and returns matching articles with title, one-line description and URL. Read-only; results are informational articles, not referral links. |
| `inspect_exchange_link` | Inspects an exchange sign-up or referral link and reports evidence on five separate points: whether the domain is a verified official domain of a listed exchange, whether it is reachable, whose referral code it carries, how CoinRebate's records list the exchange for a given country, and what rebate (if any) is configured. Unknown items are reported as unknown. It never says a link is safe, never probes unrecognized domains, and never suggests a replacement link. Read-only. |


> **Also available on the hosted endpoint:** `recommend_fee_option` — instead of a table it returns
> a single verdict ("the lowest effective fee for a user in <country> is X"), together with the
> assumptions behind it and what is deliberately not modelled. Without a volume it assumes
> $10,000 a month and says so; without a country it still gives the verdict but no referral code
> or link; for a user who already trades on Binance it stays on Binance (how to pay less there);
> it says plainly when no covered venue is available in the country, and abstains when the
> upstream data is unreliable. It is exposed only through the remote MCP endpoint
> `https://www.coinrebate.vip/api/mcp`, which needs no install.

The hosted endpoint exposes all twelve tools. The npm package exposes the eleven tools in the table.

## Bundled Agent Skill

The package includes `skills/coinrebate-fees/SKILL.md` with concise connection, tool-selection,
data-basis, and safety instructions for compatible agent runtimes.

## Privacy, logs and regions

**What leaves your machine.** Each tool call goes to CoinRebate's REST API (`https://www.coinrebate.vip`, or `COINREBATE_API_URL` if you set it) with that call's parameters — exchange, country, product type, volume, the URL to check or the search phrase — and two headers naming the tool and the package version. The package sends no account, key, cookie or conversation content, and writes nothing to disk.

**What CoinRebate records.** For each call: the hour (UTC), the tool, whether it was answered, a response-time bracket, coarse parameters (country code, product type, exchange, and a volume bracket instead of the exact amount), the request country reported by our CDN, whether the caller looks like a browser or a bot, and a source identifier calculated from the IP address with a random value replaced every day, so calls cannot be linked across days. For guide searches, the phrase after removing emails, links, wallet addresses, handles and long numbers; for links on domains we do not recognise, only the domain. These per-call records are deleted after 30 days; daily totals are kept for 180 days. The IP address is used in memory for rate limiting and is not written to these records; the web server's standard access logs (about 15 days) do record it. Full policy: https://www.coinrebate.vip/en/legal

**Regions.** Each platform restricts some countries, and CoinRebate keeps those records per platform. Pass the user's country (ISO 3166-1 alpha-2) and the tools leave out platforms restricted there. Without a country, answers give the signup link but not the referral code; with a country, a code is given only where it may be offered there. Signup links go through `https://www.coinrebate.vip/go/…`, which checks the region of whoever opens the link and returns HTTP 451 where the platform is restricted; the website and its signup links are also unavailable in mainland China, South Korea, Vietnam, the Philippines, Indonesia and Malaysia. Being on a country's list does not mean a particular person can open an account — each platform's own terms and checks decide.

## Data basis

The tools read CoinRebate's public REST API at call time. Fee, rebate and compliance data come from `data/exchanges/*.json`: fees are the benchmark rates in CoinRebate's published fee table, each with the date its entry was last updated. The `data_source` / `fetched_at` fields describe an automated CCXT refresh check, not a verification date. This is a 2026-launched platform in its growth phase, and we're upfront about that.

## Resources

- 🌐 **Website**: https://www.coinrebate.vip
- 🤖 **AI Agent Portal**: https://www.coinrebate.vip/for-agents
- 📋 **OpenAPI v4.1 spec**: https://www.coinrebate.vip/openapi.json
- 📖 **llms.txt**: https://www.coinrebate.vip/llms.txt
- 💬 **Telegram Channel**: https://t.me/coinrebatevip
- 🐛 **Issues**: https://github.com/skheman2026-sketch/coinrebate-mcp-server/issues

## Changelog

**2.5.3** — `compare_fees` takes `current_exchange` and `query`: when the user already trades on Binance (any spelling, or a mention of it in the user's own words), only Binance is listed, at its standard fee, with no referral code or link and no other exchange. `calculate_trading_cost` and `compare_fees` say when an exchange is listed as not available in the user's country instead of "no fee data". A rate limit inside a tool call comes back as a proper error with a retry hint. `get_compliant_exchanges` no longer offers the `p2p` purpose (it always failed). Capped fee discounts (Hyperliquid) take their volume limit from CoinRebate's data instead of a number in the package. The CLI `compliant --purpose` filters by product like the MCP tool. The CLI `compare` takes `--current-exchange` and `--query` the same way. In `compare_fees`, an exchange the user already has (`current_exchange`) is quoted at its standard fee with no link or code; a product whose fee data is incomplete is left out of the ranking, and an exchange with no checked fee (Aster) is named as not compared. When the volume limit of a capped discount is missing from the data, the cost is shown at the standard fee and the limit is left to the exchange's official terms.

**2.5.2** — Maintenance release: it only brings the package build in line with the current source and corrects how the package describes itself; tool names, descriptions and parameters are unchanged. Version 2.5.1 shipped an older build (its news tool still read the news page that stopped updating on 2026-08-06); 2.5.2 is built from the current source and reads the latest-articles endpoint. Answers that carry a signup link or referral code now include the affiliate disclosure, answers that state a referral discount add the VIP / futures-period caveat, a referral code is shown only when the user's country is given, and an unknown country or exchange comes back as the API's own error (for example `invalid_country`).

## License

MIT
