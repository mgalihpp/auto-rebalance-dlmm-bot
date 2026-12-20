import { describe, expect, test } from "bun:test";
import { StrategyType } from "@meteora-ag/dlmm";
import { DlmmSwapType } from "@meteora-ag/zap-sdk";
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { feeFollowUps, rebalanceNotice } from "../src/rebalance/flow.ts";
import type { PositionSnapshot } from "../src/rebalance/types.ts";

const snapshot: PositionSnapshot = {
	pool: "Pool111",
	position: "Pos111",
	owner: "Owner111",
	activeBinId: 120,
	activeBinPrice: "1",
	binStep: 25,
	lowerBinId: 90,
	upperBinId: 110,
	amountX: new BN(0),
	amountY: new BN(0),
	feeX: new BN(5),
	feeY: new BN(7),
	claimedFeeX: new BN(0),
	claimedFeeY: new BN(0),
	tokenXMint: "MintX",
	tokenYMint: "MintY",
	tokenXDecimals: 6,
	tokenYDecimals: 9,
	tokenXSymbol: "USDC",
	tokenYSymbol: "SOL",
};

describe("feeFollowUps", () => {
	test("takes the pool and settings from tunables and fees from the snapshot", () => {
		const { compound, reaccumulate } = feeFollowUps(
			snapshot,
			{
				poolAddress: "TunedPool",
				strategy: "BidAsk",
				slippageBps: 75,
				compoundFees: true,
				reaccumulateFeesToSol: false,
			},
			"jup-key",
		);
		expect(compound).toEqual({
			enabled: true,
			poolAddress: "TunedPool",
			positionAddress: "Pos111",
			feeX: snapshot.feeX,
			feeY: snapshot.feeY,
			strategy: "BidAsk",
			slippageBps: 75,
		});
		expect(reaccumulate).toEqual({
			enabled: false,
			poolAddress: "TunedPool",
			feeX: snapshot.feeX,
			feeY: snapshot.feeY,
			slippageBps: 75,
			jupiterApiKey: "jup-key",
		});
	});
});

describe("rebalanceNotice", () => {
	test("re-centers the new range on the active bin", () => {
		const notice = rebalanceNotice(
			snapshot,
			{
				minDeltaId: -10,
				maxDeltaId: 10,
				slippageBps: 50,
				estimate: {
					result: {
						swapType: DlmmSwapType.NoSwap,
						swapAmount: new BN(0),
						expectedOutput: new BN(0),
						postSwapX: new BN("2500000"),
						postSwapY: new BN("1000000000"),
						quote: null,
					},
					context: {
						lbPair: PublicKey.default,
						position: PublicKey.default,
						swapSlippageBps: 50,
						minDeltaId: -10,
						maxDeltaId: 10,
						strategy: StrategyType.Curve,
					},
				},
			},
			true,
		);
		expect(notice).toMatchObject({
			pool: "Pool111",
			pair: "USDC/SOL",
			activeBinId: 120,
			lowerBinId: 90,
			upperBinId: 110,
			newLowerBinId: 110,
			newUpperBinId: 130,
			slippageBps: 50,
			dryRun: true,
			amountXDisplay: "2.5 USDC",
			amountYDisplay: "1 SOL",
			swapsDisplay: "none",
		});
	});
});
