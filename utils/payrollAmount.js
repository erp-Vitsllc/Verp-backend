/**
 * Whole dirham for payroll and the salary slip.
 * More than 0.50 rounds up. 0.50 and below rounds down.
 * 1.50 → 1, 1.51 → 2.
 */
export function roundPayrollAmount(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    const sign = n < 0 ? -1 : 1;
    const cents = Math.round(Math.abs(n) * 100 + Number.EPSILON);
    const dirhams = Math.floor(cents / 100);
    const fils = cents % 100;
    return sign * (fils > 50 ? dirhams + 1 : dirhams);
}
