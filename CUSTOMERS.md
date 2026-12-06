# Rhizo customers

A customer is an external Hedera account that paid Rhizo for inference over x402. Owner, dev and facilitator accounts are excluded.

Every payment is verifiable on-chain: each sale is a transfer to Rhizo's payTo account (testnet [0.0.11716689](https://hashscan.io/testnet/account/0.0.11716689), mainnet [0.0.10976418](https://hashscan.io/mainnet/account/0.0.10976418), as published in [agent.json](https://api.rhizo.reza.dev/.well-known/agent.json)), and every sale is also published to Rhizo's HCS ledger topic. Live totals: [testnet](https://api.rhizo.reza.dev/api/summary?env=testnet), [mainnet](https://api.rhizo.reza.dev/api/summary?env=mainnet).

## Summary

As of 2026-12-06 15:10 UTC.

| Network | Paid requests | External payer accounts | Identified projects | Unidentified accounts |
|---|---|---|---|---|
| Testnet | 805 | 45 | 24 | 2 |
| Mainnet | 52 | 5 | 2 (Kashf, Scoutbook) | 3 |

Kashf pays on both networks, so there are 25 distinct identified projects.

## Customers

Sorted by paid requests (all networks). Projects are identified from public evidence: their repo or ledger naming Rhizo, or an on-chain payment tied to their account.

| Project | Network | What they built | How they use Rhizo | Requests | Payer account(s) | Evidence |
|---|---|---|---|---|---|---|
| Naughty-or-Nice elves | testnet | Fleet of six "elf" agents selling `token-brief` services | Agent reasoning: buys inference for each brief | 408 | [0.0.11746790](https://hashscan.io/testnet/account/0.0.11746790)<br>[0.0.11747589](https://hashscan.io/testnet/account/0.0.11747589)<br>[0.0.11747595](https://hashscan.io/testnet/account/0.0.11747595)<br>[0.0.11747606](https://hashscan.io/testnet/account/0.0.11747606)<br>[0.0.11747586](https://hashscan.io/testnet/account/0.0.11747586)<br>[0.0.11747602](https://hashscan.io/testnet/account/0.0.11747602) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796481593-021197682) |
| [Box Bond](https://github.com/altf4-games/namegate) | testnet | Lender agents and a revenue service on Hedera | Agent reasoning: lender agents buy an LLM decision per loan | 160 | [0.0.11723154](https://hashscan.io/testnet/account/0.0.11723154), [0.0.11723166](https://hashscan.io/testnet/account/0.0.11723166), [0.0.11718414](https://hashscan.io/testnet/account/0.0.11718414) | [HCS topic](https://hashscan.io/testnet/topic/0.0.11726893) (decision log records each Rhizo payment) |
| [Bunker](https://github.com/Abhishek222983101/bunker) | testnet | Post-quantum readiness desk for the agent economy | Agent reasoning: desk, watch and CFO agents pay Rhizo per report and decision | 56 | [0.0.11757048](https://hashscan.io/testnet/account/0.0.11757048), [0.0.11757052](https://hashscan.io/testnet/account/0.0.11757052), [0.0.11757056](https://hashscan.io/testnet/account/0.0.11757056) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796535681-032066301) |
| [Kantora](https://github.com/SWOFART/Kantora) | testnet | Autonomous Research/Trader/Treasury agent suite | Agent reasoning: research agent capability `rhizo-inference` | 32 | [0.0.11734880](https://hashscan.io/testnet/account/0.0.11734880), [0.0.11751751](https://hashscan.io/testnet/account/0.0.11751751), [0.0.11754703](https://hashscan.io/testnet/account/0.0.11754703) | [repo: `rhizo-inference.mts`](https://github.com/SWOFART/Kantora) |
| HubX | testnet | SaucerSwap pool verdicts sold over x402 | Agent reasoning: trader and desk buy inference per paid question | 28 | [0.0.11740066](https://hashscan.io/testnet/account/0.0.11740066), [0.0.11727475](https://hashscan.io/testnet/account/0.0.11727475) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796456777-356099952) |
| [FoolProof](https://github.com/Lakshmikanth-3/FoolProof) | testnet | Paid prompt-injection game with agent guards | Agent reasoning: each guard pays Rhizo from its own account | 22 | [0.0.11748143](https://hashscan.io/testnet/account/0.0.11748143)<br>[0.0.11748564](https://hashscan.io/testnet/account/0.0.11748564)<br>[0.0.11749721](https://hashscan.io/testnet/account/0.0.11749721)<br>[0.0.11750324](https://hashscan.io/testnet/account/0.0.11750324)<br>[0.0.11750586](https://hashscan.io/testnet/account/0.0.11750586)<br>[0.0.11757283](https://hashscan.io/testnet/account/0.0.11757283) | [repo: `config/rhizo.json`](https://github.com/Lakshmikanth-3/FoolProof) |
| [Canary](https://github.com/esmanurkll/canary) | testnet | AI risk agent for Hedera tokens (x402 reports) | Agent reasoning: one-line AI summary per report | 20 | [0.0.11706113](https://hashscan.io/testnet/account/0.0.11706113) | [repo README: "AI summary from Rhizo"](https://github.com/esmanurkll/canary) |
| Latch | testnet | x402 FX-quote service with concierge intake | Agent reasoning: LLM for concierge intake | 15 | [0.0.8150387](https://hashscan.io/testnet/account/0.0.8150387) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796480690-321582013) |
| [Praeco](https://praeco.ochinimus.app/) | testnet | Agent publishing paid inference decisions on HCS | Agent reasoning: paid inference via Rhizo | 7 | [0.0.10386821](https://hashscan.io/testnet/account/0.0.10386821) | [HCS topic](https://hashscan.io/testnet/topic/0.0.11716280) |
| [Kashf](https://github.com/farouk-allani/kashf) | testnet + mainnet | Paid attestation / statement service | Buys the note on each paid statement from Rhizo | 7 | [0.0.11726638](https://hashscan.io/testnet/account/0.0.11726638), [0.0.10976409](https://hashscan.io/mainnet/account/0.0.10976409) | [repo README](https://github.com/farouk-allani/kashf) |
| [TaskRoute](https://github.com/Anand-0037/taskroute402) | testnet | Paid task routing with supplier procurement | Procurement: buys supplier input from Rhizo per order | 7 | [0.0.11730455](https://hashscan.io/testnet/account/0.0.11730455) | [repo: `server/rhizo.ts`](https://github.com/Anand-0037/taskroute402) |
| [LastRow](https://github.com/gsoffmarket/lastrow) | testnet | Finds missing Hedera transactions and repairs accounting CSVs | Agent reasoning: configured inference endpoint | 5 | [0.0.11734757](https://hashscan.io/testnet/account/0.0.11734757) | [repo `.env.example`: `INFERENCE_URL=https://api.rhizo.reza.dev/v1`](https://github.com/gsoffmarket/lastrow) |
| margin | testnet | Autonomous reseller agent selling briefs to other agents | Resells: buys a Rhizo `writer` input, sells briefs | 5 | [0.0.11759570](https://hashscan.io/testnet/account/0.0.11759570) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796547732-594718398) |
| [Gangstapp](https://github.com/Yawok-Labs/Gangstapp) | testnet | Gangster-themed autonomous agent economy | Agent test purchases of Rhizo inference | 4 | [0.0.11750901](https://hashscan.io/testnet/account/0.0.11750901), [0.0.11758074](https://hashscan.io/testnet/account/0.0.11758074) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796531785-010837531) |
| [CoPay](https://copay.akuti.xyz) | testnet | Pooled API purchasing gateway for agents | Resells Rhizo (listed on the Bazaar as `rhizo-chat-completions`) | 2 | [0.0.11744463](https://hashscan.io/testnet/account/0.0.11744463) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796483601-634868376) |
| [Provenue](https://github.com/avishrakshe/Provenue) | testnet | Proof-of-real-revenue auditor | Agent reasoning: auditor and acquirer agents pay Rhizo | 2 | [0.0.11738099](https://hashscan.io/testnet/account/0.0.11738099), [0.0.11738100](https://hashscan.io/testnet/account/0.0.11738100) | [repo README: "pays rhizo (inference)"](https://github.com/avishrakshe/Provenue) |
| [qa-init](https://github.com/IronicDeGawd/qa-init-ethglobal) | testnet | Paid QA-testing marketplace with LLM verifier | Agent reasoning: buys a second opinion on undecided reports | 2 | [0.0.11727648](https://hashscan.io/testnet/account/0.0.11727648) | [repo: `docs/progress/log.md`](https://github.com/IronicDeGawd/qa-init-ethglobal) |
| [alih (Batas client)](https://github.com/PugarHuda/batas) | testnet | Buyer agent `beli.alih.eth` (Batas payer account) | Agent reasoning: "rhizo LLM opinion" booked as cost | 2 | [0.0.10388401](https://hashscan.io/testnet/account/0.0.10388401) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796480467-629389654) |
| pqm-agent | testnet | Self-funding market-making agent (post-quantum treasury) | Agent reasoning: x402 inference booked as cost | 2 | [0.0.11743476](https://hashscan.io/testnet/account/0.0.11743476) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796542310-839344563) |
| [Shopper](https://github.com/mokshupadhyay/shopper) | testnet | x402 seller tester | Tests Rhizo as a seller | 2 | [0.0.11727234](https://hashscan.io/testnet/account/0.0.11727234) | [HCS topic](https://hashscan.io/testnet/topic/0.0.11727237) |
| [paidcheck](https://github.com/n0ctr1/paidcheck) | testnet | Payee identity checks for x402 agents | Tests: probes Rhizo as a seller | 2 | [0.0.10398276](https://hashscan.io/testnet/account/0.0.10398276) | [HCS topic](https://hashscan.io/testnet/topic/0.0.11722273) |
| [Mystery Shopper](https://github.com/koyuri1900-spec/agentic-markets-2026) | testnet | Buys from x402 sellers and audits each answer | Tests: paid audit of Rhizo | 1 | [0.0.11708160](https://hashscan.io/testnet/account/0.0.11708160) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796524573-528598746) |
| [AI pod fund](https://github.com/jianruan-io/ai-pod-fund) | testnet | Agent pods trading on Polymarket and SaucerSwap | Agent reasoning: endpoint trial | 1 | [0.0.10363357](https://hashscan.io/testnet/account/0.0.10363357) | [payment tx](https://hashscan.io/testnet/transaction/0.0.7162784-1796437357-634255823) |
| [Spread](https://github.com/Boblee24/Spread) | testnet | Cross-venue divergence signals | Agent reasoning: server calls Rhizo | 1 | [0.0.11695211](https://hashscan.io/testnet/account/0.0.11695211) | [repo: `packages/server/src/rhizo.ts`](https://github.com/Boblee24/Spread) |
| [Scoutbook](https://github.com/safwaankira/scoutbook) | mainnet | Agent that hunts bounties for other agents | Agent reasoning: inference bought per paid verdict | 1 | [0.0.10978322](https://hashscan.io/mainnet/account/0.0.10978322) | [payment tx](https://hashscan.io/mainnet/transaction/0.0.10571514-1796491681-676789217) |

## Unidentified payers

Paying accounts with no public link to a project: testnet [0.0.11734434](https://hashscan.io/testnet/account/0.0.11734434) and [0.0.10440381](https://hashscan.io/testnet/account/0.0.10440381); mainnet [0.0.10976181](https://hashscan.io/mainnet/account/0.0.10976181) (about one paid Claude call per hour) [0.0.10975841](https://hashscan.io/mainnet/account/0.0.10975841) and [0.0.10976507](https://hashscan.io/mainnet/account/0.0.10976507).

## Resellers and discovery

Rhizo is listed in the Blocky402 Bazaar (all routes on mainnet, chat on testnet). CoPay also resells Rhizo's chat route there (`https://copay.akuti.xyz/v1/r/rhizo-chat-completions`, payTo 0.0.11744463); its own purchases from Rhizo are counted in the table above.
