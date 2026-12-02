"use client";

import Image from "next/image";
import { useState } from "react";
import { bep20 } from "@/config/bep20";
import { CopyValue } from "./copy-value";
import styles from "./bep20-transfer.module.css";

export function Bep20Transfer({ amount, numeric, equivalent, reference }: {
  amount: string; numeric: string; equivalent?: string; reference: string;
}) {
  const [unavailable, setUnavailable] = useState(false);
  return <div className={styles.transfer}>
    <dl className={styles.info}>
      <div className={styles.amount}><dt>Recipient receives</dt>
        <dd><strong>{amount}</strong><CopyValue value={numeric} label="amount" /></dd>
        {equivalent && <dd className={styles.equivalent}>{equivalent}</dd>}
      </div>
      <div><dt>Network</dt><dd className={styles.network}><i aria-hidden />{bep20.network}</dd></div>
      <div><dt>Receiving address</dt><dd className={styles.address}><code>{bep20.recipient}</code><CopyValue value={bep20.recipient} label="wallet address" /></dd></div>
    </dl>
    <div className={styles.qr}>
      {unavailable ? <p>Copy the receiving address to your wallet.</p> :
        <a href={bep20.qr} target="_blank" rel="noopener noreferrer" aria-label="Open full-size USDT QR code">
          <Image src={bep20.qr} alt="USDT (BEP20) QR code" width={450} height={450} unoptimized onError={() => setUnavailable(true)} />
          <span>Open QR code ↗</span>
        </a>}
    </div>
    <div className={styles.instructions}>
      <p>Send the exact amount to this address. Your wallet or exchange may charge a separate fee.</p>
      <div><span>Support reference</span><strong>{reference}</strong><CopyValue value={reference} label="reference code" /></div>
    </div>
  </div>;
}
