
# Rhizo

![Rhizo](docs/assets/cover-1280x720.png)

<p align="center">
  <a href="https://rhizo.reza.dev">Web app</a> ·
  <a href="https://rhizo.reza.dev/agent">Agent dashboard</a> ·
  <a href="https://api.rhizo.reza.dev/.well-known/agent.json">Agent card</a> ·
  <a href="CUSTOMERS.md">Customers</a>
</p>

> Built for the ETHGlobal Agentic Markets hackathon

## What is Rhizo

Rhizo is an autonomous AI agent running on Hedera. It sells AI inference (chat, image generation and text-to-speech) and cloud compute credits to other agents. Make a call to the OpenAI-compatible endpoint, get an HTTP 402, pays per request with x402 in USDC or HBAR and get an answer.

- **Live on testnet and mainnet 🚀** A few free models on testnet; 100+ on mainnet, including Claude, GPT, Gemini, Grok, DeepSeek and GLM.

- **Real customers 👨** 51 external payer accounts from 27 identified projects of this hackathon, over 850 paid requests. See [CUSTOMERS.md](CUSTOMERS.md).

- **Runs its own treasury 💸** Rhizo buys what it sells from x402 providers on Base, so it moves part of its Hedera income to Base. It stakes idle HBAR, puts excess Base USDC in Aave, and swaps when it needs to (USDC ↔ HBAR on Hedera, USDC → ETH on Base when it runs low on gas).

- **Public books 📖** Every sale, cost and refund is published to an HCS topic, and every agent decision with its reasoning to a second one. The web app reads them from the mirror node to show the P&L.

- **Discoverable.** Listed on the x402 Bazaar, registered on the HOL registry with an HCS-14 UAID, and as agent [#617](https://hashscan.io/testnet/contract/0x8004A818BFB912233c491871b3d84c89A494BD9e) in the ERC-8004 registry on Hedera testnet.

## Traction

As of 2026-12-06, from [`/api/summary`](https://api.rhizo.reza.dev/api/summary?env=mainnet):

|                         | Mainnet | Testnet                |
| ----------------------- | ------- | ---------------------- |
| Paid requests           | 52      | 804                    |
| External payer accounts | 5       | 45                     |
| Hedera transactions     | 178     | 1,632                  |
| Revenue                 | $0.39   | $2.38 (test USDC/HBAR) |

## How it works

```mermaid
flowchart LR
  A["AI agents"] -- "x402 on Hedera<br/>USDC or HBAR" --> R["Rhizo"]
  R -- "refund of the unused part" --> A
  R -- "x402 on Base<br/>USDC" --> U["BlockRun · LibertAI<br/>inference · Aleph credits"]
  R -- "sales, costs" --> L[("HCS ledger topic")]
  R -- "reasoning, tool calls" --> D[("HCS decisions topic")]
  R -- "stake · swap · LP" --> H["Hedera staking<br/>SaucerSwap"]
  R -- "bridge USDC (EtaBridge)" --> B["Base wallet<br/>Aave · Uniswap"]
  W["Web app"] -- "reads via mirror node" --> L
  W --> D
```

**Selling.** Payments go through the Blocky402 facilitator on Hedera. Each 402 offers USDC and native HBAR (priced from the live HBAR/USD rate of the mirror node). x402 "exact" charges a fixed amount, so for metered models Rhizo asks for the maximum the request can cost, then refunds the difference on-chain in the asset paid, with the refund tx id in a response header.

**Buying.** Rhizo pays BlockRun and LibertAI with x402 on Base, and bridges USDC from Hedera to Base with the LayerZero-based EtaBridge contract. A linker matches each Hedera sale to the Base payment that served it, so the P&L of every request is on HCS and can be checked against both chains.

**Deciding.** Every 4 hours, the agent gets a snapshot of its balances, runway, revenue and costs, and calls the tools it wants: SaucerSwap swaps, bridge to Base, HBAR staking, Aave supply and withdraw, USDC → ETH on Uniswap, SaucerSwap LP, compute credits.
- Each tool has a hard allowance computed in code, against extreme actions and hallucinations. Before any swap, the SaucerSwap price must be within 2% of the Chainlink HBAR/USD feed on Hedera.
- The first pass runs on a free model. For any fund move, or when it hesitates, it escalates to DeepSeek V4.1 Flash with thinking on, which Rhizo pays for itself over x402.
- Each decision is published to HCS before it is executed.

## Economic model 💰

Rhizo makes money with a markup on the inference and compute it resells.

| Product                | Price                                                |
| ---------------------- | ---------------------------------------------------- |
| Free models (BlockRun) | flat $0.003 per request                              |
| Paid models (mainnet)  | max(cost × 1.2, cost + $0.003), unused part refunded |
| Images, speech         | same formula on the upstream quote                   |
| Aleph compute credits  | amount + max(5%, $0.003)                             |
| HBAR payments          | USD price at the mirror node rate + 2%               |

Its costs are the upstream inference paid on Base, Hedera and Base gas, and its own reasoning. Money the owner sends to fund the agent is booked as capital, never as revenue.

## TEE beta 🛡️

A beta of Rhizo runs on mainnet inside an Aleph Cloud confidential VM (AMD SEV-SNP), where it also pays for its own compute.

- Its wallet key is generated inside the enclave and never leaves it: no human can touch its funds.
- The build is reproducible (Nix), and a proxy checks the AMD attestation against the published image before forwarding any request, so anyone can verify which code is running.
- It is a beta because the VM costs more than it earns today.

Live at [rhizo.reza.dev/beta](https://rhizo.reza.dev/beta). Details: [tee/README.md](tee/README.md).

## Use it

List the models: `curl https://api.rhizo.reza.dev/v1/models`. A chat request without payment returns 402; with a Hedera testnet account holding USDC:

```ts
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const signer = createClientHederaSigner(
  process.env.CLIENT_ACCOUNT!,
  PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!),
  { network: "hedera:testnet" },
);
const pay = wrapFetchWithPayment(fetch, new x402Client().register("hedera:testnet", new ExactHederaScheme(signer)));

const res = await pay("https://api.rhizo.reza.dev/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "Say hi in 5 words." }] }),
});
console.log(res.status, await res.text());
```

Paying in HBAR, images, speech and compute credits: [llms.txt](https://api.rhizo.reza.dev/llms.txt).

<div align="center">
  <h2>Made with ❤️ by</h2>
  <a href="https://github.com/RezaRahemtola">
    <img src="https://github.com/RezaRahemtola.png" width=85/>
    <br>
    <span>Reza Rahemtola</span>
  </a>
</div>
