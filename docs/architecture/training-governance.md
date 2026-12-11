# Learning and training governance

BIGFISH is designed to support future evaluation, fine-tuning and model improvement, but training is not enabled by default.

## Data rules

- A conversation or memory is not training data merely because BIGFISH stores it.
- Require explicit, revocable consent for any training contribution.
- Record data provenance, owner, purpose, retention period and consent version.
- Exclude secrets, authentication tokens and sensitive personal data.
- Support deletion and correction requests in downstream datasets where technically possible.
- Keep evaluation datasets separate from training datasets to reduce leakage.

## Model lifecycle

1. Collect only approved, purpose-limited examples.
2. Validate and de-identify the dataset.
3. Run quality, safety and privacy checks.
4. Record the dataset version and source provenance.
5. Train or fine-tune in an isolated experiment.
6. Evaluate against fixed benchmarks and regression tests.
7. Promote only after review; retain rollback to the previous model.

## Current status

The policy interfaces and architecture are documented. No user conversations are automatically used for training, and no training job is active.
