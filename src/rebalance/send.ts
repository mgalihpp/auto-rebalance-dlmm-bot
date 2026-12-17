import {
	ComputeBudgetProgram,
	type SignatureStatus,
	Transaction,
	type TransactionInstruction,
	TransactionMessage,
	VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { Data, Effect } from "effect";
import { AppSigner, SolanaConnection } from "../services.ts";
import { formatSig, nowStamp } from "../utils.ts";

export class SendError extends Data.TaggedError("SendError")<{
	message: string;
}> {}

export const SIMULATION_CU_LIMIT = 1_400_000;
export const MAX_CU_LIMIT = 1_400_000;
export const CU_BUFFER_MULTIPLIER = 1.1;
// Swap legs consume variable CU depending on route and pool state at landing
// slot, so the 10% default is too tight (seen: sim 40167, limit 44184,
// on-chain ComputationalBudgetExceeded). 50% headroom costs fractions of a
// cent in priority-fee cap and only applies to the swap leg. Even 1.5x still
// failed (seen: sim 40166, limit 60249, on-chain ComputationalBudgetExceeded),
// because a single Jupiter instruction can land a multi-hop route that costs
// far more than the simulation slot. Production Jupiter integrations bump
// complex routes to 400k, and the zap-sdk itself hardcodes 600k for zap-in
// (462_610 observed * 1.2 rounded up) — so the swap leg gets a floor on top
// of the multiplier. Still sim-based, not a static limit: large sims keep
// their buffered value, small sims clamp up to the floor.
export const SWAP_CU_BUFFER_MULTIPLIER = 1.5;
export const SWAP_CU_MIN_LIMIT = 400_000;
export const COMPUTE_BUDGET_PROGRAM_ID =
	"ComputeBudget111111111111111111111111111111";
// Helius getPriorityFeeEstimate levels, Min -> UnsafeMax, plus Auto: let
// Helius pick its own recommended optimal fee (`{ recommended: true }`)
// instead of pinning a percentile. High (75th percentile) lands rebalance
// legs in seconds while still costing fractions of a cent.
export const PRIORITY_LEVELS = [
	"Min",
	"Low",
	"Medium",
	"High",
	"VeryHigh",
	"UnsafeMax",
] as const;
export type PriorityLevel = (typeof PRIORITY_LEVELS)[number];
export const AUTO_PRIORITY_LEVEL = "Auto" as const;
export type PrioritySetting = PriorityLevel | typeof AUTO_PRIORITY_LEVEL;
export const PRIORITY_SETTINGS: readonly PrioritySetting[] = [
	...PRIORITY_LEVELS,
	AUTO_PRIORITY_LEVEL,
];
export const DEFAULT_PRIORITY_LEVEL: PrioritySetting = "High";
export const DEFAULT_POLL_MS = 1000;
export const DEFAULT_RESEND_MS = 2500;
export const MAX_SEND_ATTEMPTS = 3;
// Simulation-only blockhash. "finalized" is older than "confirmed" but known
// to every RPC node, so it is the safest fallback for a load-balanced simulate
// call (Helius blockhash-errors blog, "Mismatched RPCs" case; Solana cookbook
// "Be wary of lagging RPC nodes"). The simulate itself asks the node to swap
// the blockhash out (`replaceRecentBlockhash`), so this only matters for
// endpoints that ignore that flag; the real finalTx below still uses a fresh
// "confirmed" blockhash.
// Delay between simulation-blockhash retries so a lagging node can catch up
// instead of failing 3x within the same second.
export const SIM_BLOCKHASH_COMMITMENT = "finalized" as const;
export const SIM_RETRY_DELAY_MS = 1000;

export interface SendManualInput {
	tx: Transaction;
	label?: string;
	pollMs?: number;
	resendMs?: number;
	priorityLevel?: PrioritySetting;
	cuBufferMultiplier?: number;
	cuMinLimit?: number;
}

function toSendError(error: unknown): SendError {
	if (error instanceof SendError) {
		return error;
	}
	return new SendError({
		message: error instanceof Error ? error.message : String(error),
	});
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeUnitLimitWithBuffer(
	unitsConsumed: number,
	multiplier: number = CU_BUFFER_MULTIPLIER,
): number {
	if (!Number.isFinite(unitsConsumed) || unitsConsumed <= 0) {
		throw new SendError({
			message: `invalid unitsConsumed: ${String(unitsConsumed)}`,
		});
	}
	if (!Number.isFinite(multiplier) || multiplier <= 0) {
		throw new SendError({
			message: `invalid cuBufferMultiplier: ${String(multiplier)}`,
		});
	}
	const buffered = Math.ceil(unitsConsumed * multiplier);
	return Math.min(Math.max(buffered, 1), MAX_CU_LIMIT);
}

// Pure resolver so the swap floor stays offline-testable: buffer first, then
// clamp up to minLimit, then cap at MAX_CU_LIMIT.
export function resolveCuLimit(
	unitsConsumed: number,
	multiplier: number = CU_BUFFER_MULTIPLIER,
	minLimit?: number,
): number {
	const buffered = computeUnitLimitWithBuffer(unitsConsumed, multiplier);
	if (minLimit === undefined) {
		return buffered;
	}
	if (!Number.isInteger(minLimit) || minLimit < 1 || minLimit > MAX_CU_LIMIT) {
		throw new SendError({ message: `invalid cuMinLimit: ${String(minLimit)}` });
	}
	return Math.min(Math.max(buffered, minLimit), MAX_CU_LIMIT);
}

export function buildComputeBudgetInstructions(
	cuLimit: number,
	microLamports: number,
): TransactionInstruction[] {
	if (!Number.isInteger(cuLimit) || cuLimit < 1 || cuLimit > MAX_CU_LIMIT) {
		throw new SendError({ message: `invalid cuLimit: ${String(cuLimit)}` });
	}
	const price = Number.isFinite(microLamports)
		? Math.max(0, Math.floor(microLamports))
		: 0;
	const instructions = [
		ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
	];
	if (price > 0) {
		instructions.push(
			ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
		);
	}
	return instructions;
}

// Simulate the same budget shape the final tx can carry. Each ComputeBudget
// instruction costs CU, so a sim without the price instruction undercounts the
// paid tx and a tiny leg's 10% buffer can't absorb it (seen: clean-up sim
// 1487, limit 1636, on-chain ProgramFailedToComplete at 1637). The dummy price
// only shapes the simulation; the real fee is set on the final tx.
export function simulationInstructions(
	base: TransactionInstruction[],
): TransactionInstruction[] {
	return [...buildComputeBudgetInstructions(SIMULATION_CU_LIMIT, 1), ...base];
}

export function stripComputeBudgetInstructions(
	instructions: TransactionInstruction[],
): TransactionInstruction[] {
	return instructions.filter(
		(ix) => ix.programId.toBase58() !== COMPUTE_BUDGET_PROGRAM_ID,
	);
}

export function parsePriorityFeeEstimate(payload: unknown): number {
	if (typeof payload !== "object" || payload === null) {
		return 0;
	}
	const result = (payload as { result?: unknown }).result;
	if (typeof result !== "object" || result === null) {
		return 0;
	}
	const estimate = (result as { priorityFeeEstimate?: unknown })
		.priorityFeeEstimate;
	if (typeof estimate !== "number" || !Number.isFinite(estimate)) {
		return 0;
	}
	return Math.max(0, Math.floor(estimate));
}

// Pulls `{ error: { message } }` out of a fee-estimate payload for the
// no-estimate warning. Anything else means a non-Helius RPC.
function feeErrorReason(payload: unknown): string {
	if (typeof payload === "object" && payload !== null && "error" in payload) {
		const error = payload.error;
		if (typeof error === "object" && error !== null && "message" in error) {
			const message = error.message;
			if (typeof message === "string" && message !== "") {
				return `: ${message}`;
			}
		}
	}
	return " (non-Helius RPC?)";
}

async function fetchPriorityFeeEstimate(
	rpcEndpoint: string,
	serializedTxBase58: string,
	priorityLevel: PrioritySetting,
): Promise<number> {
	// `recommended` cannot be combined with `priorityLevel` (the API rejects
	// it), so Auto sends `{ recommended: true }` on its own.
	const options =
		priorityLevel === AUTO_PRIORITY_LEVEL
			? { recommended: true }
			: { priorityLevel };
	try {
		const response = await fetch(rpcEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: "1",
				method: "getPriorityFeeEstimate",
				params: [
					{
						transaction: serializedTxBase58,
						options,
					},
				],
			}),
		});
		const payload: unknown = await response.json();
		const estimate = parsePriorityFeeEstimate(payload);
		if (estimate === 0) {
			// Helius legitimately returns 0 during quiet periods (especially
			// at Low/Min). Only warn when the payload has no usable estimate.
			const raw =
				typeof payload === "object" && payload !== null
					? (payload as { result?: { priorityFeeEstimate?: unknown } }).result
							?.priorityFeeEstimate
					: undefined;
			if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
				return 0;
			}
			// Helius answers API misuse with a 200 + { error } payload, which
			// parses to 0. Never go quiet-fee: surface the reason in the log.
			console.warn(
				`[${nowStamp()}] getPriorityFeeEstimate returned no estimate${feeErrorReason(payload)} — continuing with 0 priority fee.`,
			);
		}
		return estimate;
	} catch {
		console.warn(
			`[${nowStamp()}] getPriorityFeeEstimate failed (non-Helius RPC?) — continuing with 0 priority fee.`,
		);
		return 0;
	}
}

const PROGRAM_LOG_PREFIX = "Program log: ";

// Anchor writes the failing account and both owner programs into the
// simulation logs:
//   Program log: AnchorError caused by account: user_token_x. ...
//   Program log: Left:  <actual owner>
//   Program log: Right: <expected owner>
// Without that block, a bare Custom(3007) / Custom(3012) gives nothing to act
// on. The rest of the logs stays out of the message on purpose: it can run to
// hundreds of lines and this message reaches Telegram.
export function anchorErrorContext(
	logs: readonly string[] | null | undefined,
): string | null {
	if (!logs || logs.length === 0) {
		return null;
	}
	const text = logs.map((line) =>
		line.startsWith(PROGRAM_LOG_PREFIX)
			? line.slice(PROGRAM_LOG_PREFIX.length)
			: line,
	);
	const start = text.findIndex((line) =>
		line.includes("AnchorError caused by account"),
	);
	if (start === -1) {
		return null;
	}
	const parts = [text[start] as string];
	for (const label of ["Left:", "Right:"] as const) {
		const at = text.indexOf(label, start + 1);
		if (at === -1) {
			continue;
		}
		const value = text[at + 1];
		if (value !== undefined && value !== "") {
			parts.push(`${label} ${value}`);
		}
	}
	return parts.join(" | ");
}

// Retryable send failure: rebuild with a fresh blockhash and re-sign (Helius:
// only ever re-sign with a new blockhash). Simulation and on-chain failures
// throw SendError and abort without retry.
class RetryableSendError extends Error {}

// Simulation can hit a different RPC node than the blockhash fetch on
// load-balanced endpoints, so a just-fetched hash can already read as
// unknown. Every blockhash-flavored simulation failure wants a fresh hash
// and one more attempt, not an aborted iteration.
export function isRetryableSimulationError(error: unknown): boolean {
	let text: string;
	if (typeof error === "string") {
		text = error;
	} else if (error instanceof Error) {
		text = error.message;
	} else {
		try {
			const raw = JSON.stringify(error);
			if (typeof raw !== "string") {
				return false;
			}
			text = raw;
		} catch {
			return false;
		}
	}
	return /blockhash/i.test(text) && /not\s*found|expired/i.test(text);
}

export const sendManualTransaction = Effect.fn("sendManualTransaction")(
	function* (
		input: SendManualInput,
	): Effect.fn.Return<string, SendError, SolanaConnection | AppSigner> {
		const connection = yield* SolanaConnection;
		const signer = yield* AppSigner;
		return yield* Effect.tryPromise({
			try: async () => {
				const label = input.label ?? "tx";
				const pollMs = input.pollMs ?? DEFAULT_POLL_MS;
				const resendMs = input.resendMs ?? DEFAULT_RESEND_MS;
				const priorityLevel = input.priorityLevel ?? DEFAULT_PRIORITY_LEVEL;
				const payer = signer.publicKey;
				const base = stripComputeBudgetInstructions(input.tx.instructions);
				if (base.length === 0) {
					throw new SendError({ message: "transaction has no instructions" });
				}

				let lastSignature: string | undefined;
				const sendOnce = async (attempt: number): Promise<string> => {
					// Simulate as a v0 message, never as a legacy Transaction.
					// web3.js only accepts RPC config on the VersionedTransaction
					// overload, and its legacy path overwrites recentBlockhash with
					// its own 30s-cached hash before the call — so the hash set here
					// would be thrown away and every retry would re-simulate the very
					// same hash. `replaceRecentBlockhash` tells the node to simulate
					// against a hash that is always valid for it, which removes the
					// BlockhashNotFound class entirely; the finalized hash below is
					// the fallback for endpoints that ignore the flag.
					const simBlockhash = (
						await connection.getLatestBlockhash(SIM_BLOCKHASH_COMMITMENT)
					).blockhash;
					const simInstructions = simulationInstructions(base);
					const simTx = new VersionedTransaction(
						new TransactionMessage({
							payerKey: payer,
							recentBlockhash: simBlockhash,
							instructions: simInstructions,
						}).compileToV0Message(),
					);

					// Unsigned on purpose: replaceRecentBlockhash rewrites the message
					// anyway, and sigVerify stays off for a CU-only probe.
					const simulation = await connection.simulateTransaction(simTx, {
						replaceRecentBlockhash: true,
						sigVerify: false,
					});
					if (simulation.value.err) {
						const raw = JSON.stringify(simulation.value.err);
						if (isRetryableSimulationError(raw)) {
							throw new RetryableSendError(
								`[${label}] simulation hit a stale blockhash, retrying with a fresh one: ${raw}`,
							);
						}
						const context = anchorErrorContext(simulation.value.logs);
						throw new SendError({
							message: `[${label}] simulation failed: ${raw}${context === null ? "" : ` — ${context}`}`,
						});
					}
					const unitsConsumed = simulation.value.unitsConsumed;
					if (unitsConsumed === undefined || unitsConsumed === null) {
						throw new SendError({
							message: "simulation failed to return unitsConsumed",
						});
					}
					const cuLimit = resolveCuLimit(
						unitsConsumed,
						input.cuBufferMultiplier ?? CU_BUFFER_MULTIPLIER,
						input.cuMinLimit,
					);
					// Helius documents a signed legacy transaction for its fee API
					// (the v0 shape is not listed), so the probe keeps that form
					// rather than risking a no-estimate payload that would silently
					// drop the priority fee to 0.
					const probeTx = new Transaction().add(...simInstructions);
					probeTx.feePayer = payer;
					probeTx.recentBlockhash = simBlockhash;
					probeTx.sign(signer);
					const probeBase58 = bs58.encode(probeTx.serialize());
					const microLamports = await fetchPriorityFeeEstimate(
						connection.rpcEndpoint,
						probeBase58,
						priorityLevel,
					);
					console.log(
						`[${nowStamp()}] [${label}] attempt ${attempt}/${MAX_SEND_ATTEMPTS} simulate: used=${unitsConsumed} limit=${cuLimit} fee=${microLamports}uL(${priorityLevel}) ixs=${base.length}`,
					);
					const budget = buildComputeBudgetInstructions(cuLimit, microLamports);

					const { blockhash, lastValidBlockHeight } =
						await connection.getLatestBlockhash("confirmed");
					const finalTx = new Transaction().add(...budget, ...base);
					finalTx.feePayer = payer;
					finalTx.recentBlockhash = blockhash;
					finalTx.sign(signer);
					const raw = finalTx.serialize();
					let signature: string;
					try {
						signature = await connection.sendRawTransaction(raw, {
							skipPreflight: true,
						});
					} catch (error) {
						throw new RetryableSendError(
							`[${label}] send failed: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
					lastSignature = signature;

					let lastSend = Date.now();
					for (;;) {
						let status: SignatureStatus | null | undefined;
						try {
							const statuses = await connection.getSignatureStatuses([
								signature,
							]);
							status = statuses?.value?.[0];
						} catch (error) {
							throw new RetryableSendError(
								`[${label}] status check failed: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
						if (status?.err) {
							throw new SendError({
								message: `[${label}] transaction failed: ${JSON.stringify(status.err)} (sim used=${unitsConsumed} limit=${cuLimit})`,
							});
						}
						if (
							status?.confirmationStatus === "confirmed" ||
							status?.confirmationStatus === "finalized"
						) {
							console.log(
								`[${nowStamp()}] [${label}] confirmed: ${formatSig(signature)}`,
							);
							return signature;
						}
						let currentHeight: number;
						try {
							currentHeight = await connection.getBlockHeight();
						} catch (error) {
							throw new RetryableSendError(
								`[${label}] block height check failed: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
						if (currentHeight > lastValidBlockHeight) {
							throw new RetryableSendError(`[${label}] blockhash expired`);
						}
						if (Date.now() - lastSend >= resendMs) {
							try {
								await connection.sendRawTransaction(raw, {
									skipPreflight: true,
								});
							} catch {
								// Rebroadcast is best-effort; keep polling until expiry.
							}
							lastSend = Date.now();
						}
						await sleep(pollMs);
					}
				};

				for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
					try {
						if (lastSignature !== undefined) {
							// Previous attempt errored mid-flight; it may still have
							// landed, so check before rebuilding with a new blockhash.
							try {
								const prior = await connection.getSignatureStatuses([
									lastSignature,
								]);
								const priorStatus = prior?.value?.[0];
								if (
									priorStatus?.confirmationStatus === "confirmed" ||
									priorStatus?.confirmationStatus === "finalized"
								) {
									console.log(
										`[${nowStamp()}] [${label}] confirmed: ${formatSig(lastSignature)}`,
									);
									return lastSignature;
								}
								if (priorStatus?.err) {
									throw new SendError({
										message: `[${label}] transaction failed: ${JSON.stringify(priorStatus.err)}`,
									});
								}
							} catch (error) {
								if (error instanceof SendError) {
									throw error;
								}
								// Status check itself failed; rebuild below.
							}
						}
						return await sendOnce(attempt);
					} catch (error) {
						if (error instanceof SendError || attempt >= MAX_SEND_ATTEMPTS) {
							throw error;
						}
						console.warn(
							`[${nowStamp()}] [${label}] attempt ${attempt}/${MAX_SEND_ATTEMPTS} retryable, retrying with a fresh blockhash: ${error instanceof Error ? error.message : String(error)}`,
						);
						// Give a lagging RPC node time to catch up before the next
						// attempt fetches a fresh blockhash.
						await sleep(SIM_RETRY_DELAY_MS);
					}
				}
				throw new SendError({
					message: `[${label}] failed after ${MAX_SEND_ATTEMPTS} attempts`,
				});
			},
			catch: toSendError,
		});
	},
);
