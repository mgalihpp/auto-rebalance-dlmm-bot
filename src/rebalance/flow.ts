import { StrategyType } from "@meteora-ag/dlmm";
import Decimal from "decimal.js";
import type { Tunables } from "../config.ts";
import { pairOf, type TelegramEvent } from "../telegram/notify.ts";
import {
	formatBinRange,
	formatBn,
	formatTokenAmount,
	nowStamp,
	shortAddr,
} from "../utils.ts";
import { rebalanceHalfRange } from "./plan.ts";
import { planSweepLegs, type ReaccumulateInput } from "./reaccumulate.ts";
import type { PositionSnapshot } from "./types.ts";
import { projectSpotBins } from "./uniform.ts";
import {
	type CompoundFeesInput,
	describeZapSwap,
	planZapRebalance,
	type ZapPlan,
} from "./zap.ts";

export type RebalanceSettings = Pick<
	Tunables,
	| "poolAddress"
	| "strategy"
	| "slippageBps"
	| "compoundFees"
	| "reaccumulateFeesToSol"
>;

export interface FeeFollowUps {
	compound: CompoundFeesInput;
	reaccumulate: ReaccumulateInput;
}

// What happens to the claimed fees after a zap or an in-range claim.
export function feeFollowUps(
	snapshot: Pick<PositionSnapshot, "position" | "feeX" | "feeY">,
	settings: RebalanceSettings,
	jupiterApiKey: string | undefined,
): FeeFollowUps {
	return {
		compound: {
			enabled: settings.compoundFees,
			poolAddress: settings.poolAddress,
			positionAddress: snapshot.position,
			feeX: snapshot.feeX,
			feeY: snapshot.feeY,
			strategy: settings.strategy,
			slippageBps: settings.slippageBps,
		},
		reaccumulate: {
			enabled: settings.reaccumulateFeesToSol,
			poolAddress: settings.poolAddress,
			feeX: snapshot.feeX,
			feeY: snapshot.feeY,
			slippageBps: settings.slippageBps,
			jupiterApiKey,
		},
	};
}

export function planRebalance(
	snapshot: PositionSnapshot,
	tunables: RebalanceSettings & Pick<Tunables, "rebalanceRange">,
	jupiterApiKey: string | undefined,
) {
	return planZapRebalance({
		poolAddress: tunables.poolAddress,
		positionAddress: snapshot.position,
		strategy: tunables.strategy,
		slippageBps: tunables.slippageBps,
		halfWidth: rebalanceHalfRange(
			tunables.rebalanceRange,
			snapshot.lowerBinId,
			snapshot.upperBinId,
		),
		jupiterApiKey,
	});
}

export type RebalanceNotice = Omit<
	Extract<TelegramEvent, { kind: "rebalanceNeeded" }>,
	"kind"
>;

// Shared by the loop's automatic notice and the chat /rebalance preview.
export function rebalanceNotice(
	snapshot: PositionSnapshot,
	plan: Pick<ZapPlan, "estimate" | "minDeltaId" | "maxDeltaId" | "slippageBps">,
	dryRun: boolean,
): RebalanceNotice {
	return {
		pool: snapshot.pool,
		position: snapshot.position,
		pair: pairOf(snapshot),
		activeBinId: snapshot.activeBinId,
		lowerBinId: snapshot.lowerBinId,
		upperBinId: snapshot.upperBinId,
		newLowerBinId: snapshot.activeBinId + plan.minDeltaId,
		newUpperBinId: snapshot.activeBinId + plan.maxDeltaId,
		amountXDisplay: formatTokenAmount(
			plan.estimate.result.postSwapX,
			snapshot.tokenXDecimals,
			snapshot.tokenXSymbol,
		),
		amountYDisplay: formatTokenAmount(
			plan.estimate.result.postSwapY,
			snapshot.tokenYDecimals,
			snapshot.tokenYSymbol,
		),
		slippageBps: plan.slippageBps,
		dryRun,
		swapsDisplay: describeZapSwap(plan.estimate),
	};
}

export function printPreview(
	plan: ZapPlan,
	snapshot: PositionSnapshot,
	{ compound, reaccumulate }: FeeFollowUps,
) {
	const result = plan.estimate.result;
	console.log(`[${nowStamp()}] === DLMM auto-rebalance preview (zap) ===`);
	console.log(`[${nowStamp()}] Pool:            ${snapshot.pool}`);
	console.log(`[${nowStamp()}] Position:        ${snapshot.position}`);
	console.log(`[${nowStamp()}] Active bin:      ${snapshot.activeBinId}`);
	console.log(
		`[${nowStamp()}] Current range:   ${formatBinRange(snapshot.lowerBinId, snapshot.upperBinId)}`,
	);
	console.log(
		`[${nowStamp()}] New range:       ${formatBinRange(snapshot.activeBinId + plan.minDeltaId, snapshot.activeBinId + plan.maxDeltaId)} ` +
			`(active ${snapshot.activeBinId} delta ${plan.minDeltaId}..${plan.maxDeltaId})`,
	);
	console.log(
		`[${nowStamp()}] Rebalanced:      X=${formatBn(result.postSwapX)} Y=${formatBn(result.postSwapY)}`,
	);
	if (plan.estimate.context.strategy === StrategyType.Spot) {
		const bins = projectSpotBins({
			activeId: snapshot.activeBinId,
			binStep: snapshot.binStep,
			minDelta: plan.minDeltaId,
			maxDelta: plan.maxDeltaId,
			amountX: result.postSwapX,
			amountY: result.postSwapY,
		});
		const values = bins.map((bin) => bin.value);
		console.log(
			`[${nowStamp()}] Estimated bin value (raw Y): min=${Decimal.min(...values).toFixed(0)} max=${Decimal.max(...values).toFixed(0)}`,
		);
	}
	console.log(
		`[${nowStamp()}] Swaps required:  ${describeZapSwap(plan.estimate)}`,
	);
	console.log(`[${nowStamp()}] Slippage:        ${plan.slippageBps} bps`);
	if (!compound.enabled) {
		console.log(
			`[${nowStamp()}] Compound fees:  disabled — claimed fees stay in the wallet`,
		);
	} else if (!compound.feeX.isZero() || !compound.feeY.isZero()) {
		console.log(
			`[${nowStamp()}] Compound fees:  enabled — top-up X=${formatBn(compound.feeX)} Y=${formatBn(compound.feeY)} after zap (capped by wallet balance)`,
		);
	} else {
		console.log(
			`[${nowStamp()}] Compound fees:  enabled — no claimable fees to top up`,
		);
	}
	if (!reaccumulate.enabled) {
		console.log(`[${nowStamp()}] Reaccumulate to SOL: disabled`);
	} else if (!reaccumulate.feeX.isZero() || !reaccumulate.feeY.isZero()) {
		// Preview has no wallet balance yet; execution re-caps by real balance.
		const legs = planSweepLegs({
			feeX: reaccumulate.feeX,
			feeY: reaccumulate.feeY,
			balX: reaccumulate.feeX,
			balY: reaccumulate.feeY,
			mintX: snapshot.tokenXMint,
			mintY: snapshot.tokenYMint,
		});
		const detail =
			legs === null
				? "no sweepable fees"
				: legs
						.map(
							(leg) =>
								`${leg.kind} ${formatBn(leg.amount)} ${shortAddr(leg.mint)}`,
						)
						.join(", ");
		console.log(
			`[${nowStamp()}] Reaccumulate to SOL: enabled — ${detail} after zap (capped by wallet balance)`,
		);
	} else {
		console.log(
			`[${nowStamp()}] Reaccumulate to SOL: enabled — no claimable fees to sweep`,
		);
	}
}
