import sharedCredit from "../policies/shared/credit-terms.md?raw";
import sharedDiscounts from "../policies/shared/discounts.md?raw";
import sharedReturns from "../policies/shared/returns.md?raw";
import enterpriseCredit from "../policies/enterprise/credit-terms.md?raw";
import enterpriseDiscounts from "../policies/enterprise/discounts.md?raw";
import enterpriseReturns from "../policies/enterprise/returns.md?raw";

/** The sample policy files, by set and document id, read at build time (no file system in workerd). */
export const POLICY_FILES = {
  shared: { "credit-terms": sharedCredit, discounts: sharedDiscounts, returns: sharedReturns },
  enterprise: { "credit-terms": enterpriseCredit, discounts: enterpriseDiscounts, returns: enterpriseReturns },
} as const;
