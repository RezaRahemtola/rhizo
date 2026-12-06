import { ChevronRightIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { CodeBlock } from "@/components/code-block";
import { ExternalLink } from "@/components/external-link";
import { loadVProgram, TeeBrowserVerify } from "@/components/tee-browser-verify";
import { alephMessage, hashscanMessage } from "@/components/tee-card";
import { Card } from "@/components/ui/card";
import type { TeeAttestation, TeeStatus } from "@/lib/api";
import { COMMIT, ENTITY_ID, EVM_ADDRESS, HEX64, ok, REPORT_DATA } from "@/lib/tee-values";

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <h3 className="flex items-baseline gap-2 text-sm font-medium">
        <span className="font-mono text-xs text-muted-foreground">{n}.</span>
        {title}
      </h3>
      <div className="flex flex-col gap-2.5 text-sm text-muted-foreground">{children}</div>
    </section>
  );
}


const hashscanTopic = (topic: string) => `https://hashscan.io/mainnet/topic/${topic}`;

/** The V-PROGRAM's workload ref (the item hash of the STORE message holding the image), once loaded and well-formed. */
function useWorkloadRef(itemHash: string | null): string | null {
  const [ref, setRef] = useState<string | null>(null);
  useEffect(() => {
    if (!itemHash) return;
    let live = true;
    loadVProgram(itemHash).then(
      (vp) => live && setRef(ok(HEX64, vp.workloadRef) ? vp.workloadRef : null),
      () => live && setRef(null),
    );
    return () => {
      live = false;
    };
  }, [itemHash]);
  return ref;
}

function Malformed() {
  return <p className="text-destructive">Value from the API is malformed; command omitted.</p>;
}

/** The script is fixed; the address is passed as an argument, never spliced into it. */
function reportDataScript(address: string): string {
  return `node -e 'const c = require("crypto");
console.log(c.createHash("sha384").update(Buffer.concat([
  Buffer.from("rhizo-tee-v1"), Buffer.from([0]), Buffer.from(process.argv[1].toLowerCase()),
])).digest("hex").padEnd(128, "0"))' ${address}`;
}

export function TeeVerify({ att, tee, current }: { att: TeeAttestation; tee?: TeeStatus; current: boolean }) {
  const itemHash = ok(HEX64, att.itemHash) ? att.itemHash : null;
  const provided = att.sourceCommit != null && att.imageSha256 != null;
  const rebuild = ok(COMMIT, att.sourceCommit) && ok(HEX64, att.imageSha256) ? { commit: att.sourceCommit, image: att.imageSha256 } : null;
  const evm = tee?.identity.evmAddress;
  const address = ok(EVM_ADDRESS, evm) ? evm : null;
  const rd = tee?.reportDataHex;
  const reportData = ok(REPORT_DATA, rd) ? rd : null;
  const workloadRef = useWorkloadRef(provided ? itemHash : null);
  const topics =
    tee?.topics && ok(ENTITY_ID, tee.topics.ledger) && ok(ENTITY_ID, tee.topics.decisions) ? tee.topics : null;
  const genesis = tee?.genesis && ok(ENTITY_ID, tee.genesis.topic) && Number.isSafeInteger(tee.genesis.seq) ? tee.genesis : null;
  let n = 0;
  return (
    <Card className="gap-0 p-0">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-5 py-4 font-semibold select-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon aria-hidden="true" className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
          Verify it yourself
          <span className="ml-auto text-xs font-normal text-muted-foreground">{rebuild ? "AMD signature, measurement and address checkable in your browser" : "check it yourself"}</span>
        </summary>
        <div className="flex flex-col gap-6 border-t px-5 py-5">
          <p className="text-sm text-muted-foreground">
            The books on this page are served through our proxy. The enclave's key is the only submit key of its HCS topics, so you can
            read the books on HashScan instead
            {topics ? (
              <>
                :{" "}
                <ExternalLink href={hashscanTopic(topics.decisions)} className="text-foreground">
                  decisions
                </ExternalLink>
                ,{" "}
                <ExternalLink href={hashscanTopic(topics.ledger)} className="text-foreground">
                  ledger
                </ExternalLink>
                .
              </>
            ) : (
              " once the agent is funded."
            )}
          </p>
          <Step n={++n} title="Check the attestation in your browser">
            <TeeBrowserVerify att={att} tee={tee} current={current} />
          </Step>
          <Step n={++n} title="Check the live enclave without trusting our proxy">
            <p>
              The Aleph CLI checks the AMD signature chain, the measurement against the V-PROGRAM message, the firmware floor, a fresh
              nonce, and that debug is off.
            </p>
            {itemHash ? <CodeBlock lang="sh" title="Aleph CLI" code={`aleph vprogram call ${itemHash} /api/tee --verbose`} /> : <Malformed />}
          </Step>
          {provided && (
            <Step n={++n} title="Rebuild the image from source">
              {rebuild ? (
                <>
                  <p>
                    The{" "}
                    {itemHash ? (
                      <ExternalLink href={alephMessage(itemHash)} className="text-foreground">
                        V-PROGRAM message
                      </ExternalLink>
                    ) : (
                      "V-PROGRAM message"
                    )}{" "}
                    pins its workload by reference to a STORE message
                    {workloadRef ? (
                      <>
                        {" "}
                        (
                        <ExternalLink href={alephMessage(workloadRef)} className="text-foreground font-mono">
                          {workloadRef.slice(0, 8)}…
                        </ExternalLink>
                        )
                      </>
                    ) : null}
                    : download the image this STORE message points to and compare its sha256 with your build.
                  </p>
                  <CodeBlock
                    lang="sh"
                    title="Shell"
                    code={`git checkout ${rebuild.commit}\nnix build ./tee#workload\nsha256sum result\n# expect ${rebuild.image}`}
                  />
                  <p>The measurement differs per deployment because Aleph salts the dm-verity tree randomly; the image hash is what stays constant.</p>
                </>
              ) : (
                <Malformed />
              )}
            </Step>
          )}
          {tee && (
            <Step n={++n} title="Check the agent's address belongs to this enclave">
              <p>
                The AMD-signed report's <code className="font-mono text-foreground">report_data</code> is SHA-384("rhizo-tee-v1" ‖ 0x00 ‖
                lowercase address), zero-padded to 64 bytes. The report is published in the{" "}
                {genesis ? (
                  <ExternalLink href={hashscanMessage(genesis.topic, genesis.seq)} className="text-foreground">
                    genesis HCS message
                  </ExternalLink>
                ) : (
                  "genesis HCS message once the agent is funded"
                )}
                .
              </p>
              {address && reportData ? (
                <CodeBlock lang="sh" title="Node.js" code={`${reportDataScript(address)}\n# expect ${reportData}`} />
              ) : (
                <Malformed />
              )}
            </Step>
          )}
        </div>
      </details>
    </Card>
  );
}
