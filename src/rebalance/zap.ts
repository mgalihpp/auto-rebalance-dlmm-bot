import DLMM, { getBinArraysRequiredByPositionRange } from "@meteora-ag/dlmm";
import type {
	DlmmDirectRebalanceEstimate,
	RebalanceDlmmPositionResponse,
	ZapConfig,
} from "@meteora-ag/zap-sdk";
import {
	DLMM_PROGRAM_ID,
	DlmmSwapType,
	estimateDlmmRebalanceSwap,
	getLbPairState,
	getOrCreateATAInstruction,
	getTokenAccountBalance,
	getTokenProgramFromMint,
	Zap,
} from "@meteora-ag/zap-sdk";
import {
	PublicKey,
	Transaction,
	type TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import { Data, Effect, Ref } from "effect";
import {
	type AppConfig,
	AppSigner,
	RuntimeTunables,
	SolanaConnection,
} from "../services.ts";
import { formatSig, nowStamp } from "../utils.ts";
import {
	executeReaccumulateToSol,
	type ReaccumulateInput,
	WSOL_MINT,
} from "./reaccumulate.ts";
import {
	SWAP_CU_BUFFER_MULTIPLIER,
	SWAP_CU_MIN_LIMIT,
	sendManualTransaction,
} from "./send.ts";
import { type StrategyKind, toStrategyType } from "./types.ts";

export class ZapError extends Data.TaggedError("ZapError")<{
	message: string;
}> {}

export interface ZapPlanInput {
	poolAddress: string;
	positionAddress: string;
	strategy: StrategyKind;
	slippageBps: number;
	halfWidth: number;
	favorXInActiveId: boolean;
	jupiterApiKey?: string;
}

export interface ZapPlan {
	zap: Zap;
	estimate: DlmmDirectRebalanceEstimate;
	minDeltaId: number;
	maxDeltaId: number;
	slippageBps: number;
	favorXInActiveId: boolean;
}

export interface ZapExecuteInput {
	plan: ZapPlan;
	compound: CompoundFeesInput;
	reaccumulate: ReaccumulateInput;
}

// Opt-in redeposit of the fees the zap claims to the user ATAs. The zap
// sizes its swap from position liquidity only, so claimed fees sit in the
// wallet after a rebalance unless this top-up deposits them back.
export interface CompoundFeesInput {
	enabled: boolean;
	poolAddress: string;
	positionAddress: string;
	feeX: BN;
	feeY: BN;
	strategy: StrategyKind;
	slippageBps: number;
}

// Pure cap: each leg deposits at most the claimed fee and at most the wallet
// balance. Negatives count as zero; null means there is nothing to deposit.
export function compoundTopUpAmounts(
	feeX: BN,
	feeY: BN,
	balX: BN,
	balY: BN,
): { x: BN; y: BN } | null {
	const flooredFeeX = feeX.isNeg() ? new BN(0) : feeX;
	const flooredFeeY = feeY.isNeg() ? new BN(0) : feeY;
	const flooredBalX = balX.isNeg() ? new BN(0) : balX;
	const flooredBalY = balY.isNeg() ? new BN(0) : balY;
	const x = flooredFeeX.lt(flooredBalX) ? flooredFeeX : flooredBalX;
	const y = flooredFeeY.lt(flooredBalY) ? flooredFeeY : flooredBalY;
	if (x.isZero() && y.isZero()) {
		return null;
	}
	return { x, y };
}

// DLMM addLiquidityByStrategy wraps the SOL-side deposit from native lamports
// itself, so native SOL is what that side can spend. Claims and the zap
// clean-up both close the wSOL ATA, so it usually reads 0 by now anyway.
export function compoundSpendableBalance(
	mint: string,
	ataBalance: BN,
	nativeLamports: BN,
): BN {
	return mint === WSOL_MINT ? nativeLamports : ataBalance;
}

export function toZapError(error: unknown): ZapError {
	return new ZapError({
		message: error instanceof Error ? error.message : String(error),
	});
}

export function zapConfigFor(jupiterApiKey: string | undefined): ZapConfig {
	return jupiterApiKey ? { jupiterApiKey } : {};
}

// Same engine the Meteora UI uses: simulate the rebalance off-chain for the
// new delta range, get the exact balancing swap, then build one
// remove -> swap -> zap-in sequence for the existing position.
export const planZapRebalance = Effect.fn("planZapRebalance")(function* (
	input: ZapPlanInput,
): Effect.fn.Return<ZapPlan, ZapError, SolanaConnection> {
	if (
		!Number.isInteger(input.halfWidth) ||
		input.halfWidth < 1 ||
		input.halfWidth > 1024
	) {
		return yield* new ZapError({
			message: `invalid halfWidth: ${input.halfWidth}`,
		});
	}
	const connection = yield* SolanaConnection;
	const zapConfig = zapConfigFor(input.jupiterApiKey);
	const zap = new Zap(connection, zapConfig);
	const minDeltaId = -input.halfWidth;
	const maxDeltaId = input.halfWidth;
	const estimate = yield* Effect.tryPromise({
		try: () =>
			estimateDlmmRebalanceSwap({
				lbPair: new PublicKey(input.poolAddress),
				position: new PublicKey(input.positionAddress),
				connection,
				swapSlippageBps: input.slippageBps,
				minDeltaId,
				maxDeltaId,
				strategy: toStrategyType(input.strategy),
				config: zapConfig,
			}),
		catch: toZapError,
	});
	return {
		zap,
		estimate,
		minDeltaId,
		maxDeltaId,
		slippageBps: input.slippageBps,
		favorXInActiveId: input.favorXInActiveId,
	} satisfies ZapPlan;
});

export function sendZapTx(
	tx: Transaction,
	label: string,
	cuBufferMultiplier?: number,
	cuMinLimit?: number,
): Effect.Effect<
	string,
	ZapError,
	SolanaConnection | AppSigner | RuntimeTunables
> {
	return Effect.gen(function* () {
		const tunablesRef = yield* RuntimeTunables;
		const tunables = yield* Ref.get(tunablesRef);
		return yield* Effect.mapError(
			sendManualTransaction({
				tx,
				label,
				priorityLevel: tunables.priorityLevel,
				cuBufferMultiplier,
				cuMinLimit,
			}),
			(error) => toZapError(error),
		);
	});
}

// The DLMM RebalanceLiquidity instruction requires both user token accounts
// to already exist. A wallet that never held one side has no ATA for it, and
// simulation fails with AccountNotInitialized (3012). The Meteora UI creates
// the missing ATA first — do the same, using the SDK's own helper so
// Token-2022 mints resolve to the right program.
function ensureUserTokenAccounts(
	lbPair: PublicKey,
): Effect.Effect<
	void,
	ZapError,
	SolanaConnection | AppSigner | AppConfig | RuntimeTunables
> {
	return Effect.gen(function* () {
		const connection = yield* SolanaConnection;
		const signer = yield* AppSigner;
		const owner = signer.publicKey;
		const pairState = yield* Effect.tryPromise({
			try: () => getLbPairState(connection, lbPair),
			catch: toZapError,
		});
		const instructions: TransactionInstruction[] = [];
		for (const mint of [pairState.tokenXMint, pairState.tokenYMint]) {
			const tokenProgram = yield* Effect.tryPromise({
				try: () => getTokenProgramFromMint(connection, mint),
				catch: toZapError,
			});
			const { ix } = yield* Effect.tryPromise({
				try: () =>
					getOrCreateATAInstruction(
						connection,
						mint,
						owner,
						owner,
						false,
						tokenProgram,
					),
				catch: toZapError,
			});
			if (ix) {
				instructions.push(ix);
			}
		}
		if (instructions.length === 0) {
			return;
		}
		const signature = yield* sendZapTx(
			new Transaction().add(...instructions),
			"create-atas",
		);
		console.log(
			`[${nowStamp()}] Created ${instructions.length} missing token account(s): ${formatSig(signature)}`,
		);
	});
}

// zap-sdk hands the zap-in leg one bin array per array its target range
// touches, computed as "array holding the range start" plus "the next array
// up" even when the range never reaches it. A bin array PDA that was never
// initialized still exists as an address, but the System program owns it, so
// the DLMM CPI rejects the whole zap with 3007 (AccountOwnedByWrongProgram)
// instead of reporting a missing account. Create that gap before the zap.
function missingBinArrayTransaction(
	plan: ZapPlan,
): Effect.Effect<Transaction | null, ZapError, SolanaConnection | AppSigner> {
	return Effect.gen(function* () {
		const connection = yield* SolanaConnection;
		const signer = yield* AppSigner;
		const lbPair = plan.estimate.context.lbPair;
		const pairState = yield* Effect.tryPromise({
			try: () => getLbPairState(connection, lbPair),
			catch: toZapError,
		});
		const required = getBinArraysRequiredByPositionRange(
			lbPair,
			new BN(pairState.activeId + plan.minDeltaId),
			new BN(pairState.activeId + plan.maxDeltaId),
			DLMM_PROGRAM_ID,
		);
		const infos = yield* Effect.tryPromise({
			try: () =>
				connection.getMultipleAccountsInfo(required.map((item) => item.key)),
			catch: toZapError,
		});
		const missing = required.filter((_, index) => infos[index] == null);
		if (missing.length === 0) {
			return null;
		}
		const dlmm = yield* Effect.tryPromise({
			try: () => DLMM.create(connection, lbPair),
			catch: toZapError,
		});
		const instructions: TransactionInstruction[] = [];
		for (const { key, index } of missing) {
			instructions.push(
				yield* Effect.tryPromise({
					try: () =>
						dlmm.program.methods
							.initializeBinArray(index)
							.accountsPartial({
								binArray: key,
								funder: signer.publicKey,
								lbPair,
							})
							.instruction(),
					catch: toZapError,
				}),
			);
		}
		console.log(
			`[${nowStamp()}] Bin arrays missing for the zap-in range: ${missing
				.map((item) => item.index.toString())
				.join(", ")}`,
		);
		return new Transaction().add(...instructions);
	});
}

// Wallet balance of one side's ATA. ensureUserTokenAccounts runs earlier in
// the same execute, so the ATA already exists and the helper's `ix` is null.
export function readAtaBalance(
	mint: PublicKey,
): Effect.Effect<BN, ZapError, SolanaConnection | AppSigner> {
	return Effect.gen(function* () {
		const connection = yield* SolanaConnection;
		const signer = yield* AppSigner;
		const tokenProgram = yield* Effect.tryPromise({
			try: () => getTokenProgramFromMint(connection, mint),
			catch: toZapError,
		});
		const { ataPubkey } = yield* Effect.tryPromise({
			try: () =>
				getOrCreateATAInstruction(
					connection,
					mint,
					signer.publicKey,
					signer.publicKey,
					false,
					tokenProgram,
				),
			catch: toZapError,
		});
		const raw = yield* Effect.tryPromise({
			try: () => getTokenAccountBalance(connection, ataPubkey),
			catch: toZapError,
		});
		return yield* Effect.try({
			try: () => new BN(raw),
			catch: (error) => toZapError(error),
		});
	});
}

// Deposit claimed fees back into the position's current range (post-zap or
// in-range claim). Returns the top-up signature, or null when skipped.
export function executeCompoundTopUp(
	input: CompoundFeesInput,
): Effect.Effect<
	string | null,
	ZapError,
	SolanaConnection | AppSigner | AppConfig | RuntimeTunables
> {
	return Effect.gen(function* () {
		if (!input.enabled) {
			return null;
		}
		const zero = new BN(0);
		if (input.feeX.lte(zero) && input.feeY.lte(zero)) {
			console.log(`[${nowStamp()}] Compound fees skipped: no claimable fees.`);
			return null;
		}
		const connection = yield* SolanaConnection;
		const signer = yield* AppSigner;
		const lbPair = yield* Effect.try({
			try: () => new PublicKey(input.poolAddress),
			catch: (error) => toZapError(error),
		});
		const positionPubKey = yield* Effect.try({
			try: () => new PublicKey(input.positionAddress),
			catch: (error) => toZapError(error),
		});
		const pairState = yield* Effect.tryPromise({
			try: () => getLbPairState(connection, lbPair),
			catch: toZapError,
		});
		const nativeLamports = yield* Effect.tryPromise({
			try: () => connection.getBalance(signer.publicKey),
			catch: toZapError,
		});
		const native = new BN(nativeLamports);
		const balX = compoundSpendableBalance(
			pairState.tokenXMint.toBase58(),
			yield* readAtaBalance(pairState.tokenXMint),
			native,
		);
		const balY = compoundSpendableBalance(
			pairState.tokenYMint.toBase58(),
			yield* readAtaBalance(pairState.tokenYMint),
			native,
		);
		const amounts = compoundTopUpAmounts(input.feeX, input.feeY, balX, balY);
		if (amounts === null) {
			console.log(
				`[${nowStamp()}] Compound fees skipped: wallet balance covers none of the claimed fees.`,
			);
			return null;
		}
		const fresh = yield* Effect.tryPromise({
			try: () => DLMM.create(connection, lbPair),
			catch: toZapError,
		});
		const freshPosition = yield* Effect.tryPromise({
			try: () => fresh.getPosition(positionPubKey),
			catch: toZapError,
		});
		// DLMM add-liquidity slippage is a percentage (0-100), not bps: the
		// SDK caps it at 100 and scales it by bin step.
		const tx = yield* Effect.tryPromise({
			try: () =>
				fresh.addLiquidityByStrategy({
					positionPubKey,
					totalXAmount: amounts.x,
					totalYAmount: amounts.y,
					strategy: {
						minBinId: freshPosition.positionData.lowerBinId,
						maxBinId: freshPosition.positionData.upperBinId,
						strategyType: toStrategyType(input.strategy),
					},
					user: signer.publicKey,
					slippage: input.slippageBps / 100,
				}),
			catch: toZapError,
		});
		const signature = yield* sendZapTx(tx, "compound-fees");
		console.log(
			`[${nowStamp()}] Compounded fees: X=${amounts.x.toString()} Y=${amounts.y.toString()}: ${formatSig(signature)}`,
		);
		return signature;
	});
}

export const executeZapRebalance = Effect.fn("executeZapRebalance")(function* (
	input: ZapExecuteInput,
): Effect.fn.Return<
	{ signature: string },
	ZapError,
	SolanaConnection | AppSigner | AppConfig | RuntimeTunables
> {
	const signer = yield* AppSigner;
	const { zap, estimate } = input.plan;
	yield* ensureUserTokenAccounts(estimate.context.lbPair);
	const response: RebalanceDlmmPositionResponse = yield* Effect.tryPromise({
		try: () =>
			zap.rebalanceDlmmPosition({
				user: signer.publicKey,
				liquiditySlippageBps: input.plan.slippageBps,
				favorXInActiveId: input.plan.favorXInActiveId,
				directSwapEstimate: estimate.result,
				...estimate.context,
			}),
		catch: toZapError,
	});
	console.log(
		`[${nowStamp()}] Zap estimate: current balances X=${response.estimation.currentBalances.tokenX.toString()} ` +
			`Y=${response.estimation.currentBalances.tokenY.toString()} | ` +
			`after-swap balances X=${response.estimation.afterSwap.tokenX.toString()} ` +
			`Y=${response.estimation.afterSwap.tokenY.toString()} | ` +
			`swap ${describeZapSwap(estimate)}`,
	);
	const txs: Array<readonly [string, Transaction | null | undefined]> = [
		["setup", response.setupTransaction],
		["init-bin-array", response.initBinArrayTransaction],
		["rebalance-position", response.rebalancePositionTransaction],
		["swap", response.swapTransaction],
		["ledger", response.ledgerTransaction],
		["zap-in", response.zapInTransaction],
		["clean-up", response.cleanUpTransaction],
	];
	let last = "";
	for (const [label, tx] of txs) {
		if (!tx) {
			continue;
		}
		// Every SDK init leg has landed by now, so this fills only the gap the
		// zap-in account list leaves behind.
		if (label === "zap-in") {
			const extra = yield* missingBinArrayTransaction(input.plan);
			if (extra) {
				last = yield* sendZapTx(extra, "init-bin-array-extra");
			}
		}
		last = yield* sendZapTx(
			tx,
			label,
			label === "swap" ? SWAP_CU_BUFFER_MULTIPLIER : undefined,
			label === "swap" ? SWAP_CU_MIN_LIMIT : undefined,
		);
	}
	// Startup config rejects both flags; at runtime reaccumulate wins.
	let topUp: string | null = null;
	if (input.reaccumulate.enabled && input.compound.enabled) {
		console.log(
			`[${nowStamp()}] Compound fees skipped: reaccumulate-to-SOL takes precedence.`,
		);
	}
	if (!input.reaccumulate.enabled) {
		topUp = yield* executeCompoundTopUp(input.compound);
	}
	const sweep = yield* executeReaccumulateToSol(input.reaccumulate);
	return { signature: sweep ?? topUp ?? last };
});

export function describeZapSwap(estimate: DlmmDirectRebalanceEstimate): string {
	const result = estimate.result;
	if (result.swapType === DlmmSwapType.NoSwap) {
		return "none";
	}
	const arrow = result.swapType === DlmmSwapType.XToY ? "X -> Y" : "Y -> X";
	return (
		`${arrow} amount=${result.swapAmount.toString()} ` +
		`expectedOut=${result.expectedOutput.toString()}`
	);
}
