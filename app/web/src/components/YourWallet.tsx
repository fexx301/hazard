import React, { useCallback, useEffect, useState } from 'react';
import { createPublicClient, createWalletClient, custom, http, namehash, parseAbi, type Address, type Hash } from 'viem';
import { sepolia } from 'viem/chains';
import { ExternalLink } from 'lucide-react';

const RPC = 'https://sepolia.gateway.tenderly.co';
const HOOK_ABI = parseAbi([
  'function quoteBreachBuy(bytes32 agentId, uint256 shares) view returns (uint256 cost, uint16 marginal, uint16 effective, uint16 post)',
  'function buyBreachCover(bytes32 agentId, uint256 shares, uint256 maxCost) returns (uint256 lotId)',
  'function depositSeniorLiquidity(bytes32 agentId, uint256 amount) returns (uint256 shares)',
  'function seniorSharesOf(bytes32 agentId, address lp) view returns (uint256)',
]);
const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function faucet(address to, uint256 amount)',
]);
const USD = 1_000_000n;

declare global {
  interface Window {
    ethereum?: {
      request: (args: { method: string; params?: unknown[] }) => Promise<any>;
      on?: (event: string, fn: (...args: any[]) => void) => void;
      removeListener?: (event: string, fn: (...args: any[]) => void) => void;
    };
  }
}

interface Props {
  ensName: string;
  hook: Address;
  hzUsd: Address;
  onChanged: () => void;
}

/** A judge's own wallet as an outside counterparty: real Sepolia transactions against the live hook. */
export const YourWallet: React.FC<Props> = ({ ensName, hook, hzUsd, onChanged }) => {
  const [account, setAccount] = useState<Address | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [underwritten, setUnderwritten] = useState<bigint>(0n);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<{ label: string; hash: Hash }[]>([]);
  const agentId = namehash(ensName);
  const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });

  const refresh = useCallback(async (who: Address) => {
    const [bal, shares] = await Promise.all([
      pub.readContract({ address: hzUsd, abi: ERC20_ABI, functionName: 'balanceOf', args: [who] }),
      pub.readContract({ address: hook, abi: HOOK_ABI, functionName: 'seniorSharesOf', args: [agentId, who] }),
    ]);
    setBalance(bal);
    setUnderwritten(shares);
  }, [agentId, hook, hzUsd]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (account) refresh(account).catch(() => {});
  }, [account, ensName, refresh]);

  // follow account / network switches made inside the wallet
  useEffect(() => {
    const eth = window.ethereum;
    if (!eth?.on || !account) return;
    const onAccounts = (accs: string[]) => {
      if (!accs?.length) disconnectLocal();
      else setAccount(accs[0] as Address);
    };
    const onChain = (id: string) => {
      if (id !== '0xaa36a7') {
        setError('Your wallet switched away from Sepolia. Switch back to keep trading here.');
      } else setError(null);
    };
    eth.on('accountsChanged', onAccounts);
    eth.on('chainChanged', onChain);
    return () => {
      eth.removeListener?.('accountsChanged', onAccounts);
      eth.removeListener?.('chainChanged', onChain);
    };
  }, [account]); // eslint-disable-line react-hooks/exhaustive-deps

  const disconnectLocal = () => {
    setAccount(null);
    setBalance(null);
    setUnderwritten(0n);
    setLog([]);
    setError(null);
  };

  /** Revokes this site's permission in the wallet (MetaMask supports this), then forgets the address here. */
  const disconnect = async () => {
    try {
      await window.ethereum?.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] });
    } catch {
      // wallets without revoke support: forgetting it here is all we can do
    }
    disconnectLocal();
  };

  const wallet = () => createWalletClient({ chain: sepolia, transport: custom(window.ethereum!) });

  const connect = async () => {
    setError(null);
    if (!window.ethereum) {
      setError('No browser wallet found. Install MetaMask or a similar wallet to trade from your own address.');
      return;
    }
    try {
      const [addr] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      try {
        await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xaa36a7' }] });
      } catch {
        setError('Switch your wallet to the Sepolia test network, then connect again.');
        return;
      }
      setAccount(addr as Address);
    } catch (e: any) {
      setError(e?.shortMessage ?? e?.message ?? 'The wallet declined the connection.');
    }
  };

  const run = async (label: string, fn: () => Promise<{ label: string; hash: Hash }[]>) => {
    if (!account) return;
    setBusy(label);
    setError(null);
    try {
      const done = await fn();
      setLog((prev) => [...done, ...prev]);
      await refresh(account);
      onChanged();
    } catch (e: any) {
      setError(e?.shortMessage ?? e?.message ?? `${label} didn’t complete.`);
    } finally {
      setBusy(null);
    }
  };

  const send = async (label: string, request: Parameters<ReturnType<typeof wallet>['writeContract']>[0]) => {
    const hash = await wallet().writeContract(request);
    await pub.waitForTransactionReceipt({ hash });
    return { label, hash };
  };

  const ensureAllowance = async (amount: bigint) => {
    const allowance = await pub.readContract({ address: hzUsd, abi: ERC20_ABI, functionName: 'allowance', args: [account!, hook] });
    return allowance >= amount
      ? []
      : [await send('Allowed the hook to spend your test hzUSD', { account: account!, chain: sepolia, address: hzUsd, abi: ERC20_ABI, functionName: 'approve', args: [hook, 1_000_000n * USD] })];
  };

  const getHzUsd = () =>
    run('faucet', async () => [
      await send('Received 1,000 test hzUSD', { account: account!, chain: sepolia, address: hzUsd, abi: ERC20_ABI, functionName: 'faucet', args: [account!, 1_000n * USD] }),
    ]);

  const buyCover = (dollars: number) =>
    run('cover', async () => {
      const shares = BigInt(dollars) * USD;
      const [cost] = await pub.readContract({ address: hook, abi: HOOK_ABI, functionName: 'quoteBreachBuy', args: [agentId, shares] });
      const maxCost = (cost * 102n) / 100n + 1n;
      const approvals = await ensureAllowance(maxCost);
      const buy = await send(`Bought $${dollars} of cover for $${(Number(cost) / 1e6).toFixed(2)}`, {
        account: account!, chain: sepolia, address: hook, abi: HOOK_ABI, functionName: 'buyBreachCover', args: [agentId, shares, maxCost],
      });
      return [buy, ...approvals];
    });

  const underwrite = (dollars: number) =>
    run('underwrite', async () => {
      const amount = BigInt(dollars) * USD;
      const approvals = await ensureAllowance(amount);
      const dep = await send(`Underwrote $${dollars}`, {
        account: account!, chain: sepolia, address: hook, abi: HOOK_ABI, functionName: 'depositSeniorLiquidity', args: [agentId, amount],
      });
      return [dep, ...approvals];
    });

  const button = 'rounded-md border border-ink/25 px-4 py-2 text-[15px] hover:border-ink disabled:opacity-40';
  const enough = (balance ?? 0n) >= 100n * USD;

  return (
    <section aria-labelledby="wallet-title" className="border-t border-line pt-8">
      <h2 id="wallet-title" className="text-[22px]">Trade against the market yourself</h2>
      <p className="mt-1 max-w-[75ch] text-[15px] leading-relaxed text-stone">
        Use your own wallet on Sepolia to buy cover on {ensName} or underwrite it. These are real transactions against the live hook, so your
        trade moves the odds everyone here sees. The money is test hzUSD from a faucet; you only need a little Sepolia ETH for gas.
      </p>

      {!account ? (
        <button onClick={connect} className="mt-4 rounded-md bg-ink px-4 py-2.5 text-[15px] font-semibold text-sheet hover:bg-ink/85">
          Connect your wallet
        </button>
      ) : (
        <div className="mt-4 space-y-4">
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[15px]">
            <span className="inline-flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-clear" aria-hidden="true" />
              <span className="font-mono text-[13px]">{account.slice(0, 6)}…{account.slice(-4)}</span>
            </span>
            <button onClick={disconnect} disabled={Boolean(busy)} className="text-sm text-stone underline decoration-mist hover:text-ink disabled:opacity-40">
              Disconnect
            </button>
            <span>Balance {balance === null ? '…' : `${(Number(balance) / 1e6).toLocaleString()} hzUSD`}</span>
            {underwritten > 0n && <span className="text-stone">Underwriting {(Number(underwritten) / 1e6).toLocaleString()} shares</span>}
          </p>
          <div className="flex flex-wrap gap-3">
            <button disabled={Boolean(busy)} onClick={getHzUsd} className={`press ${button}`}>{busy === 'faucet' ? 'Getting hzUSD…' : 'Get 1,000 test hzUSD'}</button>
            <button disabled={Boolean(busy) || !enough} onClick={() => buyCover(100)} className={`press ${button}`}>{busy === 'cover' ? 'Buying cover…' : 'Buy $100 of cover'}</button>
            <button disabled={Boolean(busy) || !enough} onClick={() => underwrite(500)} className={`press ${button}`}>{busy === 'underwrite' ? 'Underwriting…' : 'Underwrite $500'}</button>
          </div>
          {!enough && balance !== null && <p className="text-sm text-stone">Get test hzUSD first.</p>}
        </div>
      )}

      {error && <p role="alert" className="mt-3 border-l-4 border-warning bg-warning-soft px-3 py-2 text-[15px]">{error}</p>}
      {log.length > 0 && (
        <ul className="mt-4 space-y-1 text-[15px]">
          {log.map((l) => (
            <li key={l.hash}>
              {l.label}{' '}
              <a className="inline-flex items-center gap-1 underline decoration-mist hover:decoration-ink" href={`https://sepolia.etherscan.io/tx/${l.hash}`} target="_blank" rel="noreferrer">
                transaction <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};
