'use strict';

/**
 * The accrual day of an own expense: `expense_date` (migration 418) when set,
 * else the day it was entered. Split instead of COALESCE, so a DATE is never
 * compared with a TIMESTAMP (PostgreSQL refuses, SQLite sorts them wrong).
 *
 * `beforeEnd` is the exclusive 24:00 bound of the last day (see
 * taxReportService.loadCosts).
 */
function whereExpenseDate(query, from, to, beforeEnd) {
  return query.where((qb) => {
    qb.whereBetween('expenses.expense_date', [from, to])
      .orWhere((entered) => entered.whereNull('expenses.expense_date')
        .andWhere('expenses.created_at', '>=', from)
        .andWhere('expenses.created_at', '<', beforeEnd));
  });
}

module.exports = { whereExpenseDate };
