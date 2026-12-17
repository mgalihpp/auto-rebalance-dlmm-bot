import { describe, expect, test } from "bun:test";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
	anchorErrorContext,
	buildComputeBudgetInstructions,
	COMPUTE_BUDGET_PROGRAM_ID,
	computeUnitLimitWithBuffer,
	isRetryableSimulationError,
	parsePriorityFeeEstimate,
	resolveCuLimit,
	SendError,
	SIM_BLOCKHASH_COMMITMENT,
	SIM_RETRY_DELAY_MS,
	SWAP_CU_MIN_LIMIT,
	simulationInstructions,
} from "../src/rebalance/send.ts";

describe("computeUnitLimitWithBuffer", () => {
	test("adds a 10% buffer", () => {
		expect(computeUnitLimitWithBuffer(1000)).toBe(1100);
		expect(computeUnitLimitWithBuffer(100_000)).toBe(Math.ceil(100_000 * 1.1));
	});

	test("clamps to the 1.4M max", () => {
		expect(computeUnitLimitWithBuffer(2_000_000)).toBe(1_400_000);
	});

	test("accepts a custom multiplier (swap leg)", () => {
		expect(computeUnitLimitWithBuffer(40167, 1.5)).toBe(Math.ceil(40167 * 1.5));
		expect(computeUnitLimitWithBuffer(2_000_000, 1.5)).toBe(1_400_000);
	});

	test("rejects non-positive input", () => {
		expect(() => computeUnitLimitWithBuffer(0)).toThrow(SendError);
		expect(() => computeUnitLimitWithBuffer(-5)).toThrow(SendError);
		expect(() => computeUnitLimitWithBuffer(Number.NaN)).toThrow(SendError);
		expect(() => computeUnitLimitWithBuffer(1000, 0)).toThrow(SendError);
		expect(() => computeUnitLimitWithBuffer(1000, -1)).toThrow(SendError);
	});
});

describe("resolveCuLimit", () => {
	test("clamps small swap sims up to the swap floor", () => {
		// Regression: sim 40166 * 1.5 = 60249 still failed on-chain.
		expect(resolveCuLimit(40166, 1.5, SWAP_CU_MIN_LIMIT)).toBe(
			SWAP_CU_MIN_LIMIT,
		);
		expect(SWAP_CU_MIN_LIMIT).toBe(400_000);
	});

	test("keeps the buffered value when it already clears the floor", () => {
		expect(resolveCuLimit(500_000, 1.5, SWAP_CU_MIN_LIMIT)).toBe(
			Math.ceil(500_000 * 1.5),
		);
	});

	test("behaves like computeUnitLimitWithBuffer without a floor", () => {
		expect(resolveCuLimit(1000)).toBe(1100);
	});

	test("rejects an out-of-range floor", () => {
		expect(() => resolveCuLimit(1000, 1.1, 0)).toThrow(SendError);
		expect(() => resolveCuLimit(1000, 1.1, 1_400_001)).toThrow(SendError);
		expect(() => resolveCuLimit(1000, 1.1, 1.5)).toThrow(SendError);
	});
});

describe("buildComputeBudgetInstructions", () => {
	test("omits the price instruction when fee is zero", () => {
		const ixs = buildComputeBudgetInstructions(200_000, 0);
		expect(ixs).toHaveLength(1);
		expect(ixs[0]?.programId.toBase58()).toBe(COMPUTE_BUDGET_PROGRAM_ID);
	});

	test("includes limit + price when fee is positive", () => {
		const ixs = buildComputeBudgetInstructions(200_000, 5000);
		expect(ixs).toHaveLength(2);
		for (const ix of ixs) {
			expect(ix.programId.toBase58()).toBe(COMPUTE_BUDGET_PROGRAM_ID);
		}
	});

	test("rejects an out-of-range limit", () => {
		expect(() => buildComputeBudgetInstructions(0, 0)).toThrow(SendError);
	});
});

describe("simulationInstructions", () => {
	test("simulates every budget instruction a paid final tx carries", () => {
		// Regression: the sim lacked setComputeUnitPrice, so a clean-up leg
		// (sim 1487, limit 1636) ran out of CU on-chain at 1637.
		const base = [
			new TransactionInstruction({ keys: [], programId: PublicKey.default }),
		];
		const sim = simulationInstructions(base);
		const final = [...buildComputeBudgetInstructions(1636, 5000), ...base];
		const budgetData = (ixs: TransactionInstruction[]) =>
			ixs
				.filter((ix) => ix.programId.toBase58() === COMPUTE_BUDGET_PROGRAM_ID)
				.map((ix) => ix.data[0]);
		expect(budgetData(sim)).toEqual(budgetData(final));
		expect(sim.slice(-1)).toEqual(base);
	});
});

describe("isRetryableSimulationError", () => {
	test("retries stale blockhash simulation failures", () => {
		expect(isRetryableSimulationError("BlockhashNotFound")).toBe(true);
		expect(isRetryableSimulationError({ err: "BlockhashNotFound" })).toBe(true);
		expect(isRetryableSimulationError("blockhash not found")).toBe(true);
		expect(isRetryableSimulationError("blockhash expired")).toBe(true);
	});

	test("aborts on real program failures", () => {
		expect(isRetryableSimulationError("InstructionError")).toBe(false);
		expect(isRetryableSimulationError(null)).toBe(false);
		expect(isRetryableSimulationError(undefined)).toBe(false);
	});
});

describe("simulation blockhash tunables", () => {
	test("sim fallback blockhash is finalized so any node knows it", () => {
		expect(SIM_BLOCKHASH_COMMITMENT).toBe("finalized");
	});

	test("retry delay is positive so a lagging node can catch up", () => {
		expect(Number.isInteger(SIM_RETRY_DELAY_MS)).toBe(true);
		expect(SIM_RETRY_DELAY_MS).toBeGreaterThan(0);
	});
});

describe("parsePriorityFeeEstimate", () => {
	test("floors the Helius estimate", () => {
		expect(
			parsePriorityFeeEstimate({ result: { priorityFeeEstimate: 1234.9 } }),
		).toBe(1234);
	});

	test("falls back to zero for unknown shapes (non-Helius RPC)", () => {
		expect(parsePriorityFeeEstimate(null)).toBe(0);
		expect(parsePriorityFeeEstimate({})).toBe(0);
		expect(parsePriorityFeeEstimate({ result: {} })).toBe(0);
		expect(
			parsePriorityFeeEstimate({ result: { priorityFeeEstimate: -10 } }),
		).toBe(0);
	});
});

describe("anchorErrorContext", () => {
	const anchorLine =
		"AnchorError caused by account: user_token_x. Error Code: AccountOwnedByWrongProgram. Error Number: 3007. Error Message: The given account is owned by a different program than expected.";
	const logs = [
		"Program 11111111111111111111111111111111 invoke [1]",
		"Program log: Instruction: ZapInDlmmForInitializedPosition",
		`Program log: ${anchorLine}`,
		"Program log: Left:",
		"Program log: TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
		"Program log: Right:",
		"Program log: TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
		"Program 11111111111111111111111111111111 consumed 50000 of 1400000 compute units",
	];

	test("keeps the failing account and both owner programs", () => {
		expect(anchorErrorContext(logs)).toBe(
			`${anchorLine} | Left: TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb | Right: TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`,
		);
	});

	test("returns null when the logs carry no anchor error", () => {
		expect(anchorErrorContext(["Program log: Instruction: Swap"])).toBeNull();
		expect(anchorErrorContext([])).toBeNull();
		expect(anchorErrorContext(null)).toBeNull();
		expect(anchorErrorContext(undefined)).toBeNull();
	});

	test("keeps just the anchor line when owners are absent", () => {
		expect(anchorErrorContext([`Program log: ${anchorLine}`])).toBe(anchorLine);
	});
});
