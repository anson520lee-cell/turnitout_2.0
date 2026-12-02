import { bep20, isBep20Hash, usdtAmount } from "../../config/bep20";

const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const recipientTopic = "0x" + bep20.recipient.slice(2).toLowerCase().padStart(64, "0");
const endpoints = ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com"];
type Header = { number: string; hash: string };
type Receipt = { status: string; transactionHash: string; blockNumber: string; blockHash: string;
  logs: { address: string; topics: string[]; data: string; removed?: boolean }[] };

async function rpc<T>(endpoint: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(endpoint, {method: "POST", headers: {"content-type": "application/json"},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}), cache: "no-store", signal: AbortSignal.timeout(4500)});
  if (!res.ok) throw Error("RPC unavailable");
  const body = await res.json() as {result?: T; error?: unknown};
  if (body.error || !("result" in body)) throw Error("RPC unavailable");
  return body.result as T;
}

/** Review only. A public transaction hash identifies a transfer, not the customer who made it. */
export async function checkBep20Receipt(hash: string | null, usd: number, payerMatched: boolean): Promise<string | null> {
  if (payerMatched !== true) return "Match the sender's wallet or exchange receipt to this customer before confirming.";
  if (!hash || !isBep20Hash(hash)) return "A complete BNB Smart Chain transaction hash is required.";
  const cents = Math.round(usd * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0) return "Invalid payment amount.";
  const expected = BigInt(cents) * BigInt("10000000000000000");
  for (const endpoint of endpoints) {
    try {
      const [chain, receipt] = await Promise.all([
        rpc<string>(endpoint, "eth_chainId", []), rpc<Receipt | null>(endpoint, "eth_getTransactionReceipt", [hash]),
      ]);
      if (chain !== "0x38") continue;
      if (!receipt) continue;
      if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase() || receipt.status !== "0x1") return "This transaction did not complete successfully on BNB Smart Chain.";
      const [block, finalized] = await Promise.all([
        rpc<Header | null>(endpoint, "eth_getBlockByNumber", [receipt.blockNumber, false]),
        rpc<Header | null>(endpoint, "eth_getBlockByNumber", ["finalized", false]),
      ]);
      if (!block || !finalized || block.hash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
        BigInt(block.number) !== BigInt(receipt.blockNumber) || BigInt(finalized.number) < BigInt(block.number)) continue;
      const matches = receipt.logs.filter(log => !log.removed && log.address.toLowerCase() === bep20.token.toLowerCase() &&
        log.topics.length === 3 && log.topics[0].toLowerCase() === transfer && log.topics[2].toLowerCase() === recipientTopic);
      if (matches.length !== 1 || !/^0x[0-9a-f]{64}$/i.test(matches[0].data) || BigInt(matches[0].data) !== expected ||
        matches[0].topics[1].toLowerCase() === recipientTopic)
        return "The receipt must contain one incoming transfer of exactly " + usdtAmount(usd) + " to the checkout wallet.";
      return null;
    } catch { /* Try an independent node. Leave the claim pending if neither can verify it. */ }
  }
  return "A finalized transfer could not be verified yet. The claim stays pending; try again after confirmation.";
}
