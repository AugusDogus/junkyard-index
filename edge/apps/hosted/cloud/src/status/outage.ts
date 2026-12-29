/** How many of `checked` have to fail before it is an outage and not a few bad ones. */
export const outageAfter = (checked: number) => Math.max(1, Math.ceil(checked * 0.2));
