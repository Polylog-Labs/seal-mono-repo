/**
 * The hash-based contracts' ABIs, generated from forge into `src/abi` (#541, D6): the SDK, the CLI
 * and the relayer read the same JSON.
 */
import { Interface, type InterfaceAbi } from "ethers";
import SealPoolAbi from "../abi/SealPool.json" with { type: "json" };
import IntentAdapterAbi from "../abi/IntentAdapter.json" with { type: "json" };
import RfqAdapterAbi from "../abi/RfqAdapter.json" with { type: "json" };
import ConvertAdapterAbi from "../abi/ConvertAdapter.json" with { type: "json" };
import DepositAdapterAbi from "../abi/DepositAdapter.json" with { type: "json" };
import SealDepositAddressAbi from "../abi/SealDepositAddress.json" with { type: "json" };
import SealDepositAddressFactoryAbi from "../abi/SealDepositAddressFactory.json" with { type: "json" };
import SealRouteSolverAbi from "../abi/SealRouteSolver.json" with { type: "json" };

export const SEAL_POOL_ABI = SealPoolAbi as InterfaceAbi;
export const INTENT_ADAPTER_ABI = IntentAdapterAbi as InterfaceAbi;
export const RFQ_ADAPTER_ABI = RfqAdapterAbi as InterfaceAbi;
export const CONVERT_ADAPTER_ABI = ConvertAdapterAbi as InterfaceAbi;
export const DEPOSIT_ADAPTER_ABI = DepositAdapterAbi as InterfaceAbi;
export const DEPOSIT_ADDRESS_ABI = SealDepositAddressAbi as InterfaceAbi;
export const DEPOSIT_ADDRESS_FACTORY_ABI =
  SealDepositAddressFactoryAbi as InterfaceAbi;
export const ROUTE_SOLVER_ABI = SealRouteSolverAbi as InterfaceAbi;

export const SEAL_POOL = new Interface(SEAL_POOL_ABI);
export const INTENT_ADAPTER = new Interface(INTENT_ADAPTER_ABI);
export const RFQ_ADAPTER = new Interface(RFQ_ADAPTER_ABI);
export const CONVERT_ADAPTER = new Interface(CONVERT_ADAPTER_ABI);
export const DEPOSIT_ADAPTER = new Interface(DEPOSIT_ADAPTER_ABI);
export const DEPOSIT_ADDRESS = new Interface(DEPOSIT_ADDRESS_ABI);
export const DEPOSIT_ADDRESS_FACTORY = new Interface(
  DEPOSIT_ADDRESS_FACTORY_ABI,
);
export const ROUTE_SOLVER = new Interface(ROUTE_SOLVER_ABI);

export const ERC20 = new Interface([
  "function approve(address spender,uint256 amount) returns (bool)",
  "function allowance(address owner,address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);
