// import { Request, Router } from 'express';
// import * as svc from '../../services/payout.js';
// import { payoutErrorHandler, wrap } from '../payout.js';


// /** Apne admin middleware ke hisaab se badlein (req.admin.id ...). */
// const adminIdOf = (req: Request): number | string => {
//   const r = req as any;
//   const raw =
//     r.admin?.id ??
//     r.admin?.adminId ??
//     r.adminId ??
//     r.user?.id ??
//     r.auth?.adminId;

//   if (raw === undefined || raw === null) {
//     throw new svc.PayoutError(401, 'Unauthorized');
//   }

//   return /^\d+$/.test(String(raw)) ? Number(raw) : raw;
// };

// export const adminPayoutRouter = Router();

// // Withdrawal summary
// adminPayoutRouter.get(
//   '/withdrawals/summary',
//   wrap(async (req, res) => res.json(await svc.adminSummary(req.query)))
// );

// // Withdrawal CSV export
// adminPayoutRouter.get(
//   '/withdrawals/export',
//   wrap(async (req, res) => {
//     const csv = await svc.adminExportCsv(req.query);

//     res.setHeader('Content-Type', 'text/csv; charset=utf-8');
//     res.setHeader(
//       'Content-Disposition',
//       'attachment; filename="withdrawals.csv"'
//     );

//     res.send(csv);
//   })
// );

// // Withdrawal list
// adminPayoutRouter.get(
//   '/withdrawals',
//   wrap(async (req, res) => res.json(await svc.adminListWithdrawals(req.query)))
// );

// // Existing withdrawal stats
// adminPayoutRouter.get(
//   '/withdrawals/stats',
//   wrap(async (_req, res) => res.json(await svc.adminWithdrawalStats()))
// );

// // Withdrawal detail
// adminPayoutRouter.get(
//   '/withdrawals/:id',
//   wrap(async (req, res) =>
//     res.json(await svc.adminWithdrawalDetail(adminIdOf(req), req.params.id))
//   )
// );

// // New withdrawal status update
// adminPayoutRouter.post(
//   '/withdrawals/:id/status',
//   wrap(async (req, res) =>
//     res.json(
//       await svc.adminStatus(adminIdOf(req), req.params.id, req.body)
//     )
//   )
// );

// // Existing approve / pay / reject
// adminPayoutRouter.post(
//   '/withdrawals/:id/approve',
//   wrap(async (req, res) =>
//     res.json(await svc.adminApprove(adminIdOf(req), req.params.id))
//   )
// );

// adminPayoutRouter.post(
//   '/withdrawals/:id/pay',
//   wrap(async (req, res) =>
//     res.json(
//       await svc.adminMarkPaid(adminIdOf(req), req.params.id, req.body)
//     )
//   )
// );

// adminPayoutRouter.post(
//   '/withdrawals/:id/reject',
//   wrap(async (req, res) =>
//     res.json(
//       await svc.adminReject(adminIdOf(req), req.params.id, req.body)
//     )
//   )
// );

// // Payment methods
// adminPayoutRouter.get(
//   '/payment-methods',
//   wrap(async (req, res) => res.json(await svc.adminListMethods(req.query)))
// );

// adminPayoutRouter.post(
//   '/payment-methods/:id/verify',
//   wrap(async (req, res) =>
//     res.json(await svc.adminVerifyMethod(req.params.id))
//   )
// );

// adminPayoutRouter.post(
//   '/payment-methods/:id/reject',
//   wrap(async (req, res) =>
//     res.json(await svc.adminRejectMethod(req.params.id, req.body))
//   )
// );

// adminPayoutRouter.get('/withdraw-amounts', wrap(async (_req, res) => res.json(await gw.getAmounts())));
// adminPayoutRouter.post('/withdraw-amounts', wrap(async (req, res) => res.json(await gw.setAmounts(req.body))));

// adminPayoutRouter.use(payoutErrorHandler);












import { Request, Router } from 'express';
import * as svc from '../../services/payout.js';
import * as gw from '../../services/payoutGateway.js';
import { payoutErrorHandler, wrap } from '../payout.js';

/** Apne admin middleware ke hisaab se badlein (req.admin.id ...). */
const adminIdOf = (req: Request): number | string => {
  const r = req as any;
  const raw =
    r.admin?.id ??
    r.admin?.adminId ??
    r.adminId ??
    r.user?.id ??
    r.auth?.adminId;

  if (raw === undefined || raw === null) {
    throw new svc.PayoutError(401, 'Unauthorized');
  }

  return /^\d+$/.test(String(raw)) ? Number(raw) : raw;
};

export const adminPayoutRouter = Router();

// Withdrawal summary
adminPayoutRouter.get(
  '/withdrawals/summary',
  wrap(async (req, res) => res.json(await svc.adminSummary(req.query)))
);

// Withdrawal CSV export
adminPayoutRouter.get(
  '/withdrawals/export',
  wrap(async (req, res) => {
    const csv = await svc.adminExportCsv(req.query);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="withdrawals.csv"'
    );

    res.send(csv);
  })
);

// Withdrawal list
adminPayoutRouter.get(
  '/withdrawals',
  wrap(async (req, res) => res.json(await svc.adminListWithdrawals(req.query)))
);

// Existing withdrawal stats
adminPayoutRouter.get(
  '/withdrawals/stats',
  wrap(async (_req, res) => res.json(await svc.adminWithdrawalStats()))
);

// Withdrawal detail
adminPayoutRouter.get(
  '/withdrawals/:id',
  wrap(async (req, res) =>
    res.json(await svc.adminWithdrawalDetail(adminIdOf(req), req.params.id))
  )
);

// Withdrawal status update
adminPayoutRouter.post(
  '/withdrawals/:id/status',
  wrap(async (req, res) =>
    res.json(
      await svc.adminStatus(adminIdOf(req), req.params.id, req.body)
    )
  )
);

// Approve withdrawal
adminPayoutRouter.post(
  '/withdrawals/:id/approve',
  wrap(async (req, res) =>
    res.json(await svc.adminApprove(adminIdOf(req), req.params.id))
  )
);

// Mark withdrawal paid
adminPayoutRouter.post(
  '/withdrawals/:id/pay',
  wrap(async (req, res) =>
    res.json(
      await svc.adminMarkPaid(adminIdOf(req), req.params.id, req.body)
    )
  )
);

// Reject withdrawal
adminPayoutRouter.post(
  '/withdrawals/:id/reject',
  wrap(async (req, res) =>
    res.json(
      await svc.adminReject(adminIdOf(req), req.params.id, req.body)
    )
  )
);

// Payment methods
adminPayoutRouter.get(
  '/payment-methods',
  wrap(async (req, res) => res.json(await svc.adminListMethods(req.query)))
);

adminPayoutRouter.post(
  '/payment-methods/:id/verify',
  wrap(async (req, res) =>
    res.json(await svc.adminVerifyMethod(req.params.id))
  )
);

adminPayoutRouter.post(
  '/payment-methods/:id/reject',
  wrap(async (req, res) =>
    res.json(await svc.adminRejectMethod(req.params.id, req.body))
  )
);

// Withdrawal amounts: get configured amounts
adminPayoutRouter.get(
  '/withdraw-amounts',
  wrap(async (_req, res) => res.json(await gw.getAmounts()))
);

// Withdrawal amounts: update configured amounts
adminPayoutRouter.post(
  '/withdraw-amounts',
  wrap(async (req, res) => res.json(await gw.setAmounts(req.body)))
);

adminPayoutRouter.use(payoutErrorHandler);