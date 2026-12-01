const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });

/**
 * A spend amount in dollars and cents. Spend above zero that rounds to $0.00
 * (a few app calls at $0.0006 each) reads "<$0.01", never as nothing spent.
 */
export function formatSpendUsd(value: number): string {
  if (value > 0 && value < 0.005) return "<$0.01";
  return USD.format(value);
}
