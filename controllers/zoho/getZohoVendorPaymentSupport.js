import ZohoBill from '../../models/ZohoBill.js';
import ZohoExpense from '../../models/ZohoExpense.js';
import ZohoVendor from '../../models/ZohoVendor.js';
import {
    fetchLocations,
    fetchNextVendorPaymentNumber,
    fetchPaymentAccounts,
    fetchPaymentModes,
    getZohoOrganizationId,
} from '../../services/zohoService.js';
import {
    toZohoBillApiShape,
    toZohoExpenseApiShape,
} from '../../utils/zohoPurchaseMappers.js';
import { buildVendorPaymentDefaults } from './buildVendorPaymentDefaults.js';
import { mapZohoErrorStatus } from './zohoVendorPaymentUtils.js';

async function listOpenVendorBillsFromDb(vendorId) {
    const organizationId = getZohoOrganizationId();
    const docs = await ZohoBill.find({
        organizationId,
        isActive: true,
        vendorId: String(vendorId).trim(),
        balance: { $gt: 0 },
    })
        .select('-zohoRaw')
        .sort({ date: -1 })
        .lean();

    return docs.map(toZohoBillApiShape).filter(Boolean);
}

async function listOpenVendorExpensesFromDb(vendorId) {
    const organizationId = getZohoOrganizationId();
    const docs = await ZohoExpense.find({
        organizationId,
        isActive: true,
        vendorId: String(vendorId).trim(),
        status: { $nin: ['reimbursed', 'invoiced', 'void', 'deleted'] },
    })
        .select('-zohoRaw')
        .sort({ date: -1 })
        .lean();

    return docs
        .map(toZohoExpenseApiShape)
        .filter(Boolean)
        .filter((expense) => {
            const total = Number(expense.total ?? expense.amount) || 0;
            return total > 0;
        });
}

async function loadVendorPayables(vendorId) {
    const id = String(vendorId || '').trim();
    if (!id) {
        return { bills: [], expenses: [], source: 'none' };
    }

    const [bills, expenses] = await Promise.all([
        listOpenVendorBillsFromDb(id).catch(() => []),
        listOpenVendorExpensesFromDb(id).catch(() => []),
    ]);

    return {
        bills,
        expenses,
        source: 'database',
    };
}

export const getZohoVendorPaymentSupport = async (req, res) => {
    try {
        const vendorId = String(req.query?.vendorId || '').trim();
        const accountsOnly = String(req.query?.accountsOnly || '').toLowerCase() === 'true';

        // Cheap path for cross-org Paid Through / Fine Payable dropdown: full Chart of Accounts.
        if (accountsOnly) {
            const includeInactive =
                String(req.query?.includeInactive || '').toLowerCase() === 'true' ||
                String(req.query?.includeInactive || '').trim() === '1' ||
                // default true: same complete CoA as Fine / Utility Bills
                req.query?.includeInactive === undefined;
            try {
                const accounts = await fetchPaymentAccounts({ includeInactive });
                return res.status(200).json({
                    success: true,
                    data: { accounts },
                    meta: {
                        accountCount: accounts.length,
                        includeInactive,
                        organizationId: getZohoOrganizationId(),
                    },
                });
            } catch (accountsErr) {
                const message =
                    accountsErr?.message || 'Failed to load Zoho Chart of Accounts';
                const status =
                    Number(accountsErr?.code) === 429 || /rate limit|blocked|429/i.test(message)
                        ? 429
                        : mapZohoErrorStatus(message);
                return res.status(status).json({
                    success: false,
                    message,
                    data: { accounts: [] },
                    meta: {
                        accountCount: 0,
                        includeInactive,
                        organizationId: getZohoOrganizationId(),
                    },
                });
            }
        }
        const [accounts, payables, locations, paymentModes, vendorContact, nextPaymentNumber] =
            await Promise.all([
                fetchPaymentAccounts({ includeInactive: true }),
                vendorId
                    ? loadVendorPayables(vendorId)
                    : Promise.resolve({ bills: [], expenses: [], source: 'none' }),
                fetchLocations(),
                fetchPaymentModes(),
                vendorId
                    ? ZohoVendor.findOne({
                          organizationId: getZohoOrganizationId(),
                          $or: [{ zohoContactId: vendorId }, { zohoVendorId: vendorId }],
                      })
                          .lean()
                          .then((doc) =>
                              doc?.zohoRaw && typeof doc.zohoRaw === 'object'
                                  ? doc.zohoRaw
                                  : doc
                                    ? {
                                          contact_id: doc.zohoContactId,
                                          contact_name: doc.contactName,
                                          company_name: doc.companyName,
                                          payment_terms: doc.paymentTerms,
                                          payment_terms_label: doc.paymentTermsLabel,
                                      }
                                    : null,
                          )
                    : Promise.resolve(null),
                fetchNextVendorPaymentNumber().catch(() => ''),
            ]);

        const vendorDefaults = buildVendorPaymentDefaults(vendorContact || null, locations);

        return res.status(200).json({
            success: true,
            data: {
                accounts,
                bills: payables.bills,
                expenses: payables.expenses,
                locations,
                paymentModes,
                vendorDefaults,
                nextPaymentNumber: String(nextPaymentNumber || '').trim(),
            },
            meta: {
                accountCount: accounts.length,
                billCount: payables.bills.length,
                expenseCount: payables.expenses.length,
                locationCount: locations.length,
                paymentModeCount: paymentModes.length,
                source: payables.source || 'zoho',
            },
        });
    } catch (error) {
        console.error('[ZohoVendorPaymentSupport] Failed:', error?.message || error);

        const message = error?.message || 'Failed to fetch Zoho payment support data';

        return res.status(mapZohoErrorStatus(message)).json({
            success: false,
            message,
        });
    }
};
