import { isAutoPromotionFeatureAvailable } from "../config/env";
import { AppError } from "../errors/app_error";
import type { PromotionTrustState } from "../models/promotion_trust_state";
import { PromotionTrustStateRepository } from "../repositories/promotion_trust_state_repository";

/** Exact, code-owned acknowledgement for both enable and emergency disable. */
export const AUTO_PROMOTION_CONFIRMATION_HEADER =
  "X-Rhythm-Auto-Promotion-Confirmation";
export const AUTO_PROMOTION_CONFIRMATION_VALUE = "enable-auto-promotion";

export interface AutoPromotionSettingsState {
  availability: boolean;
  state: PromotionTrustState;
}

/** Historical trust/consent remains readable; global opt-in cannot apply changes. */
export class AutoPromotionSettingsService {
  constructor(
    private readonly repository = new PromotionTrustStateRepository(),
    _legacyAvailability = isAutoPromotionFeatureAvailable,
  ) {}

  async getStateAsync(): Promise<AutoPromotionSettingsState> {
    return {
      availability: false,
      state: await this.repository.getSingletonAsync(),
    };
  }

  async setEnabledAsync(
    enabled: boolean,
    confirmation: string | undefined,
  ): Promise<AutoPromotionSettingsState> {
    if (confirmation !== AUTO_PROMOTION_CONFIRMATION_VALUE) {
      throw AppError.forbidden(
        "Explicit auto-promotion confirmation is required",
      );
    }

    if (!enabled) {
      return {
        availability: false,
        state: await this.repository.disableAutoPromotionAsync(),
      };
    }

    throw AppError.conflict(
      "Every proposed improvement requires explicit human approval",
    );
  }
}
