import {
	buildLiquidityStrategyParameters,
	getLiquidityStrategyParameterBuilder,
	StrategyType,
	toAmountIntoBins,
} from "@meteora-ag/dlmm";
import BN from "bn.js";
import Decimal from "decimal.js";

// Estimate the Spot allocation using the same SDK parameter builder as zap.
// Values are in raw Y units, with X valued at each bin's price.
export function projectSpotBins(input: {
	activeId: number;
	binStep: number;
	minDelta: number;
	maxDelta: number;
	amountX: BN;
	amountY: BN;
}) {
	const active = new BN(input.activeId);
	const min = new BN(input.minDelta);
	const max = new BN(input.maxDelta);
	const step = new BN(input.binStep);
	const favorX = false;
	const { x0, y0, deltaX, deltaY } = buildLiquidityStrategyParameters(
		input.amountX,
		input.amountY,
		min,
		max,
		step,
		favorX,
		active,
		getLiquidityStrategyParameterBuilder(StrategyType.Spot),
	);
	const base = new Decimal(1).plus(new Decimal(input.binStep).div(10_000));
	return toAmountIntoBins(
		active,
		min,
		max,
		deltaX,
		deltaY,
		x0,
		y0,
		step,
		favorX,
	).map((bin) => ({
		binId: bin.binId.toNumber(),
		value: new Decimal(bin.amountX.toString())
			.mul(base.pow(bin.binId.toNumber()))
			.plus(bin.amountY.toString()),
	}));
}
