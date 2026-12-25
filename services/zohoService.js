import fs from 'fs/promises';
import path from 'path';
import axios from 'axios';
import {
    readZohoTokens,
    writeZohoTokens,
    issueOAuthState,
    validateOAuthState,
} from '../utils/zohoTokenStore.js';
import { getZohoOrgContext, withZohoOrganization } from '../utils/zohoOrgContext.js';

const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_OAUTH_SCOPES = [
    'ZohoBooks.contacts.READ',
    'ZohoBooks.contacts.CREATE',
    'ZohoBooks.contacts.UPDATE',
    'ZohoBooks.estimates.READ',
    'ZohoBooks.vendorpayments.READ',
    'ZohoBooks.vendorpayments.CREATE',
    'ZohoBooks.vendorpayments.UPDATE',
    'ZohoBooks.bills.READ',
    'ZohoBooks.bills.CREATE',
    'ZohoBooks.bills.UPDATE',
    'ZohoBooks.purchaseorders.READ',
    'ZohoBooks.purchaseorders.CREATE',
    'ZohoBooks.purchaseorders.UPDATE',
    'ZohoBooks.items.READ',
    'ZohoBooks.items.CREATE',
    'ZohoBooks.items.UPDATE',
    'ZohoBooks.expenses.READ',
    'ZohoBooks.expenses.CREATE',
    'ZohoBooks.accountants.READ',
    'ZohoBooks.accountants.CREATE',
    'ZohoBooks.accountants.UPDATE',
    'ZohoBooks.settings.READ',
    // Banking list + Expense Refund (Money In) bank transactions
    'ZohoBooks.banking.READ',
    'ZohoBooks.banking.CREATE',
    // Vendor Credits API is /vendorcredits; OAuth module name is debitnotes
    'ZohoBooks.debitnotes.READ',
    'ZohoBooks.debitnotes.CREATE',
    'ZohoBooks.debitnotes.UPDATE',
];

function splitOAuthScopes(value) {
    return String(value || '')
        .split(/[,\s]+/)
        .map((scope) =>
            scope
                .trim()
                .replace(/^ZohoBooks\.vendorcredits\./i, 'ZohoBooks.debitnotes.'),
        )
        .filter(Boolean);
}

/** Env scopes plus required defaults (vendor credits must not be dropped by an old .env). */
function mergeOAuthScopes(envScope) {
    const seen = new Set();
    const merged = [];
    [...DEFAULT_OAUTH_SCOPES, ...splitOAuthScopes(envScope)].forEach((scope) => {
        const key = scope.toLowerCase();
        if (!key || seen.has(key)) return;
        seen.add(key);
        merged.push(scope);
    });
    return merged.join(',');
}

export function tokenHasScope(grantedScope, required) {
    const granted = splitOAuthScopes(grantedScope).map((scope) => scope.toLowerCase());
    if (!granted.length) return null;
    const need = String(required || '').trim().toLowerCase();
    if (!need) return true;
    if (granted.includes(need)) return true;
    if (granted.some((scope) => scope === 'zohobooks.fullaccess.all' || scope.endsWith('.fullaccess'))) {
        return true;
    }
    return false;
}

export function getZohoConfig() {
    return {
        clientId: process.env.ZOHO_CLIENT_ID || '',
        clientSecret: process.env.ZOHO_CLIENT_SECRET || '',
        redirectUri: process.env.ZOHO_REDIRECT_URI || '',
        organizationId: process.env.ZOHO_ORGANIZATION_ID || '',
        nnitOrganizationId: process.env.ZOHO_ORGANIZATION_ID_NNIT || '',
        oauthScope: mergeOAuthScopes(process.env.ZOHO_OAUTH_SCOPE),
        accountsBaseUrl: (process.env.ZOHO_ACCOUNTS_BASE_URL || 'https://accounts.zoho.com').replace(
            /\/$/,
            '',
        ),
        booksApiBase: (process.env.ZOHO_BOOKS_API_BASE || 'https://www.zohoapis.com/books/v3').replace(
            /\/$/,
            '',
        ),
    };
}

/**
 * Active Zoho Books organization id:
 * 1) request/async context (withZohoOrganization / multi-org)
 * 2) ZOHO_ORGANIZATION_ID env (default / first Zoho)
 */
export function getZohoOrganizationId() {
    const fromContext = String(getZohoOrgContext()?.organizationId || '').trim();
    if (fromContext) return fromContext;

    const organizationId = String(getZohoConfig().organizationId || '').trim();
    if (!organizationId) {
        throw new Error(
            'Zoho Books organization is not configured. Set ZOHO_ORGANIZATION_ID or pass organizationId/companyId.',
        );
    }
    return organizationId;
}

function assertOAuthConfig(config) {
    if (!config.clientId || !config.clientSecret || !config.redirectUri) {
        throw new Error(
            'Zoho OAuth is not configured. Set ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, and ZOHO_REDIRECT_URI.',
        );
    }
}

function assertBooksConfig(config) {
    assertOAuthConfig(config);
    // Org may come from AsyncLocalStorage instead of env.
    getZohoOrganizationId();
}

function buildTokenPayload(tokenResponse, existing = {}) {
    const expiresIn = Number(tokenResponse?.expires_in) || 3600;
    const apiDomain = String(
        tokenResponse?.api_domain || existing?.api_domain || process.env.ZOHO_API_DOMAIN || 'https://www.zohoapis.com',
    ).replace(/\/$/, '');

    return {
        access_token: tokenResponse.access_token,
        refresh_token: tokenResponse.refresh_token,
        expires_in: expiresIn,
        expires_at: Date.now() + expiresIn * 1000,
        api_domain: apiDomain,
        scope: tokenResponse.scope || existing.scope || '',
    };
}

function resolveBooksApiBase(config, stored) {
    const apiDomain = String(
        stored?.api_domain || process.env.ZOHO_API_DOMAIN || 'https://www.zohoapis.com',
    ).replace(/\/$/, '');

    if (process.env.ZOHO_BOOKS_API_BASE) {
        return config.booksApiBase;
    }

    return `${apiDomain}/books/v3`;
}

function resolveTokenExpiry(stored) {
    const expiresAt = Number(stored?.expires_at) || 0;
    if (expiresAt > 0) return expiresAt;

    const updatedAt = Number(stored?.updated_at) || 0;
    const expiresIn = Number(stored?.expires_in) || 3600;
    if (updatedAt > 0) return updatedAt + expiresIn * 1000;

    return 0;
}

export async function buildAuthorizationUrl({ organizationId = '' } = {}) {
    const config = getZohoConfig();
    assertOAuthConfig(config);

    const orgId = String(organizationId || '').trim() || String(config.organizationId || '').trim();
    if (!orgId) {
        throw new Error(
            'organizationId is required to connect Zoho (pass organizationId or set ZOHO_ORGANIZATION_ID).',
        );
    }

    const state = issueOAuthState({ organizationId: orgId });
    const params = new URLSearchParams({
        scope: config.oauthScope,
        client_id: config.clientId,
        response_type: 'code',
        redirect_uri: config.redirectUri,
        access_type: 'offline',
        prompt: 'consent',
        state,
    });

    return {
        authorizationUrl: `${config.accountsBaseUrl}/oauth/v2/auth?${params.toString()}`,
        state,
        scope: config.oauthScope,
        organizationId: orgId,
    };
}

export async function validateOAuthCallbackState(state) {
    const receivedState = String(state || '').trim();

    if (!receivedState) {
        throw new Error('Missing OAuth state parameter');
    }

    const validated = validateOAuthState(receivedState);
    if (!validated?.ok) {
        throw new Error('Invalid or expired OAuth state parameter');
    }
    return validated;
}

async function requestTokens(params, config) {
    const body = new URLSearchParams(params);
    const response = await axios.post(`${config.accountsBaseUrl}/oauth/v2/token`, body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 30000,
    });

    const data = response.data || {};
    if (!data.access_token) {
        throw new Error(data.error || data.message || 'Zoho token response did not include access_token');
    }

    return data;
}

export async function exchangeAuthorizationCode(code, { state } = {}) {
    const config = getZohoConfig();
    assertOAuthConfig(config);

    if (!code) {
        throw new Error('Authorization code is required');
    }

    const validated = await validateOAuthCallbackState(state);
    const organizationId =
        String(validated.organizationId || '').trim() ||
        String(config.organizationId || '').trim();

    if (!organizationId) {
        throw new Error(
            'OAuth state did not include organizationId. Reconnect with ?organizationId=…',
        );
    }

    const tokenResponse = await requestTokens(
        {
            grant_type: 'authorization_code',
            client_id: config.clientId,
            client_secret: config.clientSecret,
            redirect_uri: config.redirectUri,
            code: String(code),
        },
        config,
    );

    const existing = (await readZohoTokens(organizationId)) || {};
    const payload = buildTokenPayload(
        {
            ...tokenResponse,
            refresh_token: tokenResponse.refresh_token || existing.refresh_token,
        },
        existing,
    );
    payload.organization_id = organizationId;

    if (!payload.refresh_token) {
        throw new Error(
            'Zoho did not return a refresh_token. Re-authorize with access_type=offline and prompt=consent.',
        );
    }

    await writeZohoTokens(payload, organizationId);
    return payload;
}

async function refreshAccessToken(refreshToken, organizationId) {
    const config = getZohoConfig();
    assertOAuthConfig(config);
    const orgId = String(organizationId || '').trim() || getZohoOrganizationId();

    const tokenResponse = await requestTokens(
        {
            grant_type: 'refresh_token',
            client_id: config.clientId,
            client_secret: config.clientSecret,
            refresh_token: refreshToken,
        },
        config,
    );

    const existing = (await readZohoTokens(orgId)) || {};
    const payload = buildTokenPayload(
        {
            ...tokenResponse,
            refresh_token: tokenResponse.refresh_token || refreshToken || existing.refresh_token,
        },
        existing,
    );
    payload.organization_id = orgId;

    await writeZohoTokens(payload, orgId);
    return payload.access_token;
}

export async function getAccessToken() {
    const config = getZohoConfig();
    assertOAuthConfig(config);
    const organizationId = getZohoOrganizationId();

    const stored = await readZohoTokens(organizationId);
    if (!stored?.refresh_token && !stored?.access_token) {
        throw new Error(
            `Zoho is not connected for organization ${organizationId}. Complete OAuth via /api/zoho/auth-url?organizationId=${organizationId}`,
        );
    }

    const expiresAt = resolveTokenExpiry(stored);
    const accessTokenStillValid =
        stored.access_token && expiresAt - TOKEN_EXPIRY_BUFFER_MS > Date.now();

    if (accessTokenStillValid) {
        return stored.access_token;
    }

    if (!stored.refresh_token) {
        throw new Error('Zoho refresh_token is missing. Re-authorize Zoho Books integration.');
    }

    return refreshAccessToken(stored.refresh_token, organizationId);
}

function extractZohoContactPage(data, kind) {
    if (Array.isArray(data?.contacts)) return data.contacts;
    if (kind === 'customer' && Array.isArray(data?.customers)) return data.customers;
    if (kind === 'vendor' && Array.isArray(data?.vendors)) return data.vendors;
    return [];
}

async function getBooksRequestContext() {
    const config = getZohoConfig();
    assertBooksConfig(config);
    const organizationId = getZohoOrganizationId();

    const stored = (await readZohoTokens(organizationId)) || {};
    return {
        config,
        organizationId,
        booksApiBase: resolveBooksApiBase(config, stored),
        accessToken: await getAccessToken(),
        grantedScope: String(stored.scope || ''),
    };
}

function throwZohoBooksFailure(organizationId, message, zohoCode, httpStatus) {
    const text = String(message || 'Zoho Books request failed');
    const code = Number(zohoCode);
    const limited = isZohoBooksRateLimitError({ message: text, zohoCode: code }) || Number(httpStatus) === 429;
    if (limited) noteZohoOrganizationRateLimit(organizationId, text, code || 45);
    const error = new Error(
        limited ? (zohoOrganizationRateLimitMessage(organizationId) || text) : text,
    );
    if (limited) {
        error.zohoCode = Number.isFinite(code) ? code : 45;
        error.code = 429;
    } else if (Number.isFinite(code)) {
        error.zohoCode = code;
    }
    throw error;
}

function assertZohoOrganizationAvailable(organizationId) {
    const held = zohoOrganizationRateLimitMessage(organizationId);
    if (!held) return;
    const error = new Error(held);
    error.zohoCode = 45;
    error.code = 429;
    throw error;
}

async function requestZohoBooks(pathname, { method = 'get', params = {}, data, timeout = 30000 } = {}) {
    const { organizationId, booksApiBase, accessToken, grantedScope } =
        await getBooksRequestContext();
    assertZohoOrganizationAvailable(organizationId);

    const isWrite = String(method).toLowerCase() !== 'get';
    if (isWrite) {
        console.log(
            `[ZohoBooks →] ${String(method).toUpperCase()} ${booksApiBase}${pathname}`,
            `org=${organizationId}`,
            `token=…${String(accessToken).slice(-8)}`,
            `granted_scope=${grantedScope || '(not stored)'}`,
        );
        if (data) console.log('[ZohoBooks →] payload:', JSON.stringify(data, null, 2));
    }

    try {
        const response = await axios({
            method,
            url: `${booksApiBase}${pathname}`,
            params: {
                organization_id: organizationId,
                ...params,
            },
            data,
            headers: {
                Authorization: `Zoho-oauthtoken ${accessToken}`,
                ...(data ? { 'Content-Type': 'application/json' } : {}),
            },
            timeout,
        });

        const body = response.data || {};
        if (Number(body.code) !== 0) {
            console.error(
                `[ZohoBooks ✗] ${String(method).toUpperCase()} ${pathname} org=${organizationId}`,
                `HTTP ${response.status} zoho_code=${body.code}:`,
                JSON.stringify(body),
            );
            throwZohoBooksFailure(organizationId, body.message, body.code, response.status);
        }

        if (isWrite) {
            console.log(
                `[ZohoBooks ✓] ${String(method).toUpperCase()} ${pathname} org=${organizationId} zoho_code=${body.code} message="${body.message || ''}"`,
            );
        }
        return body;
    } catch (error) {
        const zohoStatus = error?.response?.status;
        const zohoBody = error?.response?.data;
        const zohoMessage = zohoBody?.message;
        if (zohoStatus || zohoBody) {
            console.error(
                `[ZohoBooks ✗] ${String(method).toUpperCase()} ${pathname} org=${organizationId}`,
                `HTTP ${zohoStatus ?? '?'} zoho_code=${zohoBody?.code ?? '?'}:`,
                typeof zohoBody === 'object' ? JSON.stringify(zohoBody) : String(zohoBody ?? ''),
            );
        } else if (isWrite) {
            console.error(
                `[ZohoBooks ✗] ${String(method).toUpperCase()} ${pathname} org=${organizationId} (no Zoho response):`,
                error?.message || error,
            );
        }
        if (error?.code === 429 && !error?.response) throw error;
        const message = zohoMessage || error?.message || 'Zoho Books request failed';
        if (isZohoBooksRateLimitError({ message, zohoCode: zohoBody?.code }) || Number(zohoStatus) === 429) {
            throwZohoBooksFailure(organizationId, message, zohoBody?.code || 45, zohoStatus || 429);
        }
        throw new Error(message);
    }
}

async function fetchPaginatedZohoBooks(
    pathname,
    key,
    { params = {}, timeout = 30000, maxPages = Infinity, perPage = 200, startPage = 1 } = {},
) {
    const rows = [];
    let page = Math.max(1, Number(startPage) || 1);
    let hasMore = true;
    const pageLimit = Number.isFinite(maxPages) && maxPages > 0 ? Math.floor(maxPages) : Infinity;
    let pagesFetched = 0;

    while (hasMore && pagesFetched < pageLimit) {
        const data = await requestZohoBooks(pathname, {
            params: {
                ...params,
                page,
                per_page: perPage,
            },
            timeout,
        });
        const pageRows = Array.isArray(data?.[key]) ? data[key] : [];
        rows.push(...pageRows);

        hasMore = Boolean(data.page_context?.has_more_page);
        page += 1;
        pagesFetched += 1;

        if (!pageRows.length) {
            hasMore = false;
            break;
        }
    }

    return {
        rows,
        hasMore: Boolean(hasMore),
        pageCount: pagesFetched,
        nextPage: hasMore ? page : null,
        startPage: Math.max(1, Number(startPage) || 1),
    };
}

/**
 * Fetch up to maxRows from Zoho starting at startPage (Zoho page size typically 200).
 * Used for progressive sync (e.g. first 400, then next 400).
 */
export async function fetchZohoBooksChunk(
    pathname,
    key,
    { params = {}, timeout = 60000, startPage = 1, maxRows = 400, perPage = 200 } = {},
) {
    const limit = Math.max(1, Number(maxRows) || 400);
    const pageSize = Math.max(1, Math.min(200, Number(perPage) || 200));
    const maxPages = Math.ceil(limit / pageSize);

    const result = await fetchPaginatedZohoBooks(pathname, key, {
        params,
        timeout,
        startPage,
        maxPages,
        perPage: pageSize,
    });

    const rows = result.rows.slice(0, limit);
    // If we truncated within a page, still more to fetch from same next page logic
    const hasMore = result.hasMore || result.rows.length > limit;

    return {
        rows,
        hasMore: Boolean(hasMore),
        nextPage: hasMore ? result.nextPage || (Number(startPage) || 1) + result.pageCount : null,
        pageCount: result.pageCount,
    };
}

async function fetchAllZohoBooksRows(pathname, key, options = {}) {
    const result = await fetchPaginatedZohoBooks(pathname, key, options);
    return result.rows;
}

export async function fetchVendors() {
    const config = getZohoConfig();
    assertBooksConfig(config);
    const organizationId = getZohoOrganizationId();

    const stored = (await readZohoTokens(organizationId)) || {};
    const booksApiBase = resolveBooksApiBase(config, stored);
    const accessToken = await getAccessToken();
    const vendors = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
        let response;
        try {
            response = await axios.get(`${booksApiBase}/vendors`, {
                params: {
                    organization_id: organizationId,
                    page,
                    per_page: 200,
                },
                headers: {
                    Authorization: `Zoho-oauthtoken ${accessToken}`,
                },
                timeout: 30000,
            });
        } catch (error) {
            const zohoMessage = error?.response?.data?.message;
            throw new Error(zohoMessage || error?.message || 'Failed to fetch vendors from Zoho Books');
        }

        const data = response.data || {};
        if (Number(data.code) !== 0) {
            throw new Error(data.message || 'Failed to fetch vendors from Zoho Books');
        }

        const pageVendors = extractZohoContactPage(data, 'vendor');
        vendors.push(...pageVendors);

        hasMore = Boolean(data.page_context?.has_more_page);
        page += 1;

        if (!pageVendors.length) {
            break;
        }
    }

    return vendors;
}

/**
 * List Zoho Books organizations available to the connected OAuth user
 * (VEGA + NNIT under the same Zoho login).
 */
export async function fetchZohoOrganizations() {
    try {
        const data = await requestZohoBooks('/organizations', {
            timeout: 30000,
        });
        const rows = Array.isArray(data?.organizations) ? data.organizations : [];
        return rows
            .map((row) => ({
                organizationId: String(row?.organization_id || row?.organizationId || '').trim(),
                name: String(row?.name || '').trim(),
                isDefault: Boolean(row?.is_default_org),
                isActive: row?.is_org_active !== false && row?.isOrgActive !== false,
            }))
            .filter((row) => row.organizationId);
    } catch (error) {
        console.warn('[ZohoOrganizations] Failed:', error?.message || error);
        return [];
    }
}

async function fetchCustomerPages(pathname, extraParams = {}) {
    const config = getZohoConfig();
    assertBooksConfig(config);
    const organizationId = getZohoOrganizationId();

    const stored = (await readZohoTokens(organizationId)) || {};
    const booksApiBase = resolveBooksApiBase(config, stored);
    const accessToken = await getAccessToken();
    const customers = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
        let response;
        try {
            response = await axios.get(`${booksApiBase}${pathname}`, {
                params: {
                    organization_id: organizationId,
                    page,
                    per_page: 200,
                    ...extraParams,
                },
                headers: {
                    Authorization: `Zoho-oauthtoken ${accessToken}`,
                },
                timeout: 30000,
            });
        } catch (error) {
            const zohoMessage = error?.response?.data?.message;
            const status = error?.response?.status;
            const wrapped = new Error(zohoMessage || error?.message || 'Failed to fetch customers from Zoho Books');
            wrapped.status = status;
            throw wrapped;
        }

        const data = response.data || {};
        if (Number(data.code) !== 0) {
            throw new Error(data.message || 'Failed to fetch customers from Zoho Books');
        }

        const pageCustomers = extractZohoContactPage(data, 'customer');
        customers.push(...pageCustomers);

        hasMore = customerPageHasMore(data, pageCustomers.length, 200);
        page += 1;

        if (!pageCustomers.length || page > 500) {
            break;
        }
    }

    return customers;
}

function customerPageHasMore(data, rowCount, perPage) {
    const flag = data?.page_context?.has_more_page;
    if (flag === true || flag === 'true' || flag === 1) return true;
    if (flag === false || flag === 'false' || flag === 0) return false;
    return rowCount >= perPage;
}

function keepCustomerContacts(rows) {
    return (Array.isArray(rows) ? rows : []).filter((row) => {
        const type = String(row?.contact_type || '').trim().toLowerCase();
        return !type || type === 'customer';
    });
}

export async function fetchCustomers() {
    const attempts = [
        () => fetchCustomerPages('/contacts', { contact_type: 'customer', filter_by: 'Status.All' }),
        () => fetchCustomerPages('/contacts', { contact_type: 'customer' }),
        () => fetchCustomerPages('/customers', { filter_by: 'Status.All' }),
        () => fetchCustomerPages('/customers'),
    ];
    let lastError = null;
    for (const attempt of attempts) {
        try {
            return keepCustomerContacts(await attempt());
        } catch (error) {
            lastError = error;
            const message = String(error?.message || '');
            if (/not connected|not configured|re-authorize|refresh_token|rate limit|too many requests/i.test(message)) {
                throw error;
            }
        }
    }
    throw lastError || new Error('Failed to fetch customers from Zoho Books');
}

export async function fetchVendorPayments(params = {}) {
    const allowedParams = [
        'vendor_name',
        'reference_number',
        'payment_number',
        'date',
        'date_start',
        'date_end',
        'payment_mode',
        'vendor_id',
        'bill_id',
        'description',
        'filter_by',
        'search_text',
        'sort_column',
    ];
    const cleanParams = {};

    allowedParams.forEach((key) => {
        const value = params?.[key];
        if (value !== undefined && value !== null && String(value).trim() !== '') {
            cleanParams[key] = String(value).trim();
        }
    });

    const syncAllPages =
        params?.syncAllPages === true ||
        params?.sync_all_pages === true ||
        String(params?.syncAllPages || params?.sync_all_pages || '').trim() === 'true';

    return fetchAllZohoBooksRows('/vendorpayments', 'vendorpayments', {
        params: cleanParams,
        maxPages: syncAllPages ? Infinity : 3,
        timeout: syncAllPages ? 120000 : 45000,
    });
}

function wrapVendorCreditAuthError(error, organizationId = '') {
    const message = String(error?.message || '');
    if (/not authorized|unauthorized|invalid oauth scope|code.?57|permission|access denied/i.test(message)) {
        const org = String(organizationId || '').trim();
        return new Error(
            `Zoho blocked Vendor Credit (not authorized${org ? ` for org ${org}` : ''}). This is not an ERP Accounts flowchart permission. Click Reconnect Zoho, sign in as a Zoho user who can create Vendor Credits, and accept ZohoBooks.debitnotes.CREATE. Then try Save again.`,
        );
    }
    return error instanceof Error ? error : new Error(message || 'Zoho vendor credit failed');
}

export async function createVendorCredit(payload = {}, requestParams = {}) {
    try {
        const { grantedScope, organizationId } = await getBooksRequestContext();
        if (tokenHasScope(grantedScope, 'ZohoBooks.debitnotes.CREATE') === false) {
            throw wrapVendorCreditAuthError(
                new Error('not authorized: missing ZohoBooks.debitnotes.CREATE'),
                organizationId,
            );
        }
        const response = await requestZohoBooks('/vendorcredits', {
            method: 'post',
            data: payload,
            params: requestParams,
            timeout: 30000,
        });
        return response.vendor_credit || response.vendorcredit || response;
    } catch (error) {
        const org = String(getZohoOrgContext()?.organizationId || '').trim();
        throw wrapVendorCreditAuthError(error, org);
    }
}

export async function markVendorCreditOpen(vendorCreditId) {
    const id = String(vendorCreditId || '').trim();
    if (!id) throw new Error('Vendor credit id is required.');

    const openCredit = async () => {
        const response = await requestZohoBooks(
            `/vendorcredits/${encodeURIComponent(id)}/status/open`,
            { method: 'post', timeout: 30000 },
        );
        return response.vendor_credit || response.vendorcredit || response;
    };

    try {
        return await openCredit();
    } catch (error) {
        const message = String(error?.message || '');
        if (/has not been approved/i.test(message)) {
            try {
                await requestZohoBooks(`/vendorcredits/${encodeURIComponent(id)}/submit`, {
                    method: 'post',
                    timeout: 30000,
                });
            } catch (submitErr) {
                console.warn('[ZohoBooks] Vendor credit submit skipped:', submitErr?.message || submitErr);
            }
            await requestZohoBooks(`/vendorcredits/${encodeURIComponent(id)}/approve`, {
                method: 'post',
                timeout: 30000,
            });
            try {
                return await openCredit();
            } catch (openErr) {
                if (/already|approved|open/i.test(String(openErr?.message || ''))) {
                    return { code: 0, message: 'Vendor credit approved in Zoho.' };
                }
                throw wrapVendorCreditAuthError(openErr);
            }
        }
        throw wrapVendorCreditAuthError(error);
    }
}

/**
 * Upload a file to an existing Zoho Books vendor credit.
 * POST /vendorcredits/{vendor_credit_id}/attachment (multipart field name: attachment).
 */
export async function uploadVendorCreditAttachment(
    vendorCreditId,
    { buffer, filename = 'attachment.pdf', mimeType = 'application/pdf' } = {},
) {
    const id = String(vendorCreditId || '').trim();
    if (!id) throw new Error('Vendor credit id is required.');
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Attachment file is empty.');
    }

    const safeName = String(filename || 'attachment.pdf')
        .replace(/[\\"\r\n]/g, '_')
        .trim()
        .slice(0, 200) || 'attachment.pdf';
    const contentType = String(mimeType || 'application/pdf').trim() || 'application/pdf';
    const boundary = `----ZohoVendorCreditAttachment${Date.now()}${Math.random().toString(36).slice(2)}`;
    const preamble = Buffer.from(
        `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="attachment"; filename="${safeName}"\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`,
        'utf8',
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([preamble, buffer, epilogue]);

    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();
    const pathname = `/vendorcredits/${encodeURIComponent(id)}/attachment`;

    console.log(
        `[ZohoBooks →] POST ${booksApiBase}${pathname}`,
        `org=${organizationId}`,
        `file=${safeName}`,
        `bytes=${buffer.length}`,
    );

    try {
        const response = await axios({
            method: 'post',
            url: `${booksApiBase}${pathname}`,
            params: { organization_id: organizationId },
            data: body,
            headers: {
                Authorization: `Zoho-oauthtoken ${accessToken}`,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': body.length,
            },
            timeout: 90000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
        });

        const responseBody = response.data || {};
        if (Number(responseBody.code) !== 0) {
            throw new Error(responseBody.message || 'Zoho vendor credit attachment upload failed');
        }

        console.log(
            `[ZohoBooks ✓] POST ${pathname} org=${organizationId} attachment="${safeName}"`,
        );
        return responseBody;
    } catch (error) {
        const zohoMessage = error?.response?.data?.message || error?.message;
        console.error(
            `[ZohoBooks ✗] POST ${pathname} org=${organizationId}:`,
            typeof error?.response?.data === 'object'
                ? JSON.stringify(error.response.data)
                : String(zohoMessage || error),
        );
        throw new Error(zohoMessage || 'Zoho vendor credit attachment upload failed');
    }
}

export async function createVendorPayment(payload = {}) {
    const response = await requestZohoBooks('/vendorpayments', {
        method: 'post',
        data: payload,
        timeout: 30000,
    });

    // Zoho returns the created record as "vendorpayment" or "payment" depending on org/version.
    // Some orgs only return top-level payment_id + message — normalize so local upsert works.
    const nested = response?.vendorpayment || response?.payment;
    const paymentId = String(
        nested?.payment_id ||
            nested?.vendorpayment_id ||
            nested?.id ||
            response?.payment_id ||
            response?.vendorpayment_id ||
            '',
    ).trim();

    if (nested && typeof nested === 'object') {
        return {
            ...nested,
            payment_id: paymentId || nested.payment_id,
        };
    }

    if (paymentId) {
        return {
            ...(response && typeof response === 'object' ? response : {}),
            payment_id: paymentId,
        };
    }

    return response;
}

/**
 * Latest journal entry number in this org, used to preview the next Journal#.
 */
function nextJournalEntryNumber(raw) {
    const value = String(raw || '').trim();
    const match = value.match(/(\d+)\s*$/);
    if (!match) return '';
    const width = match[1].length;
    const nextNum = String(Number(match[1]) + 1).padStart(width, '0');
    return value.slice(0, match.index) + nextNum;
}

export async function fetchLatestJournalEntryNumber() {
    let data;
    try {
        data = await requestZohoBooks('/journals', {
            params: {
                page: 1,
                per_page: 200,
                sort_column: 'journal_date',
                sort_order: 'D',
            },
            timeout: 20000,
        });
    } catch {
        data = await requestZohoBooks('/journals', {
            params: { page: 1, per_page: 200 },
            timeout: 20000,
        });
    }
    const rows = Array.isArray(data?.journals) ? data.journals : [];
    let last = '';
    let lastNum = -1;
    for (const row of rows) {
        const raw = String(row?.entry_number || row?.journal_number || '').trim();
        const match = raw.match(/(\d+)\s*$/);
        if (!match) continue;
        const num = Number(match[1]);
        if (num > lastNum) {
            lastNum = num;
            last = raw;
        }
    }
    if (!last) return { last: '', next: '' };
    return { last, next: nextJournalEntryNumber(last) };
}

/**
 * Upload a file onto a Zoho Books manual journal.
 * POST /journals/{journal_id}/attachment
 */
export async function uploadJournalAttachment(
    journalId,
    { buffer, filename = 'attachment.pdf', mimeType = 'application/pdf' } = {},
) {
    const id = String(journalId || '').trim();
    if (!id) throw new Error('Journal id is required.');
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Attachment file is empty.');
    }

    const safeName = String(filename || 'attachment.pdf')
        .replace(/[\\"\r\n]/g, '_')
        .trim()
        .slice(0, 200) || 'attachment.pdf';
    const contentType = String(mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
    const boundary = `----ZohoJournalAttachment${Date.now()}${Math.random().toString(36).slice(2)}`;
    const preamble = Buffer.from(
        `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="attachment"; filename="${safeName}"\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`,
        'utf8',
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([preamble, buffer, epilogue]);

    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();
    const pathname = `/journals/${encodeURIComponent(id)}/attachment`;

    const response = await axios({
        method: 'post',
        url: `${booksApiBase}${pathname}`,
        params: { organization_id: organizationId },
        data: body,
        headers: {
            Authorization: `Zoho-oauthtoken ${accessToken}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
        },
        timeout: 90000,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
    });

    const responseBody = response.data || {};
    if (Number(responseBody.code) !== 0) {
        throw new Error(responseBody.message || 'Zoho journal attachment upload failed');
    }
    return responseBody;
}

export async function createZohoJournal(payload = {}) {
    try {
        const response = await requestZohoBooks('/journals', {
            method: 'post',
            data: payload,
            timeout: 30000,
        });
        return response.journal || response;
    } catch (err) {
        const msg = String(err?.message || '');
        if (/scope|permission|not authorized|access denied|oauth/i.test(msg)) {
            throw new Error(
                `${msg} Re-connect Zoho Books with ZohoBooks.accountants.CREATE (Chart of Accounts journals).`,
            );
        }
        throw err;
    }
}

export async function updateZohoJournal(journalId, payload = {}) {
    const id = String(journalId || '').trim();
    if (!id) throw new Error('Journal id is required.');
    try {
        const response = await requestZohoBooks(`/journals/${encodeURIComponent(id)}`, {
            method: 'put',
            data: payload,
            timeout: 30000,
        });
        return response.journal || response;
    } catch (err) {
        const msg = String(err?.message || '');
        if (/scope|permission|not authorized|access denied|oauth/i.test(msg)) {
            throw new Error(
                `${msg} Re-connect Zoho Books with ZohoBooks.accountants.UPDATE (Chart of Accounts journals).`,
            );
        }
        throw err;
    }
}

/**
 * Zoho general-ledger lines for a vendor payment (debit + credit).
 * GET /transactions/{transaction_id}/journals?entity_type=vendor_payment
 */
export async function fetchTransactionJournalView(transactionId, { entityType = 'vendor_payment' } = {}) {
    const id = String(transactionId || '').trim();
    if (!id) return null;

    const data = await requestZohoBooks(`/transactions/${encodeURIComponent(id)}/journals`, {
        params: {
            entity_type: entityType,
        },
        timeout: 20000,
    });
    return data;
}

export async function fetchVendorPaymentById(paymentId) {
    const id = String(paymentId || '').trim();
    if (!id) return null;

    const data = await requestZohoBooks(`/vendorpayments/${encodeURIComponent(id)}`, {
        timeout: 30000,
    });

    return data.vendorpayment || data.payment || null;
}

export async function updateVendorPayment(paymentId, payload = {}) {
    const id = String(paymentId || '').trim();
    if (!id) throw new Error('Payment id is required.');

    const response = await requestZohoBooks(`/vendorpayments/${encodeURIComponent(id)}`, {
        method: 'put',
        data: payload,
        timeout: 30000,
    });

    return response.vendorpayment || response.payment || response;
}

/**
 * Download Zoho Books vendor payment PDF (accept=pdf / Accept: application/pdf).
 * Throws if Zoho does not return a PDF for this resource.
 */
export async function fetchVendorPaymentPdf(paymentId) {
    const id = String(paymentId || '').trim();
    if (!id) {
        throw new Error('Payment id is required.');
    }

    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();

    const response = await axios({
        method: 'get',
        url: `${booksApiBase}/vendorpayments/${encodeURIComponent(id)}`,
        params: {
            organization_id: organizationId,
            accept: 'pdf',
        },
        headers: {
            Authorization: `Zoho-oauthtoken ${accessToken}`,
            Accept: 'application/pdf',
        },
        responseType: 'arraybuffer',
        timeout: 60000,
        validateStatus: () => true,
    });

    const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
    const buffer = Buffer.from(response.data || []);

    if (response.status >= 400 || !contentType.includes('pdf')) {
        let message = 'Zoho did not return a PDF for this payment.';
        try {
            const asText = buffer.toString('utf8');
            const parsed = JSON.parse(asText);
            if (parsed?.message) message = parsed.message;
        } catch {
            /* keep default */
        }
        throw new Error(message);
    }

    const disposition = String(response.headers?.['content-disposition'] || '');
    const match = disposition.match(/filename\*?=(?:UTF-8''|")?([^\";]+)/i);
    const rawName = match?.[1] ? decodeURIComponent(match[1].replace(/"/g, '')) : '';
    const filename = rawName || `Payment-${id}.pdf`;

    return { buffer, filename, contentType: 'application/pdf' };
}

export async function createBill(payload = {}, requestParams = {}) {
    const response = await requestZohoBooks('/bills', {
        method: 'post',
        data: payload,
        params: requestParams,
        timeout: 30000,
    });

    return response.bill || response;
}

function sanitizeZohoDocumentBillNumber(value) {
    return String(value || '')
        .trim()
        .replace(/\s+/g, '-')
        .replace(/[^\w./-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 50);
}

function isZohoDuplicateBillNumber(message) {
    return /already|exist|duplicate|unique/i.test(String(message || ''));
}

function isZohoBillNumberRuleError(message) {
    return /bill_number|auto.?number|ignore_auto|cannot specify|do not specify/i.test(
        String(message || ''),
    );
}

/**
 * Create a Zoho bill using the ERP document id as Bill#
 * (fine ID, utility bill no, etc.). Zoho "Serial No." stays a separate custom field.
 *
 * When auto Bill# is enabled, Zoho rejects a custom bill_number unless
 * ignore_auto_number_generation=true is sent as a query param.
 */
export async function createBillWithZohoSerial(payload = {}) {
    const rest = { ...(payload || {}) };
    const billNumber = sanitizeZohoDocumentBillNumber(rest.bill_number || rest.billNumber);
    delete rest.bill_number;
    delete rest.billNumber;

    const post = (number, { ignoreAuto = false } = {}) => {
        const data = { ...rest };
        const params = {};
        if (number) {
            data.bill_number = number;
            if (ignoreAuto) params.ignore_auto_number_generation = 'true';
        }
        return createBill(data, params);
    };

    const postCustom = async (number, ignoreAuto) => {
        try {
            return await post(number, { ignoreAuto });
        } catch (err) {
            const msg = String(err?.message || '');
            if (!isZohoDuplicateBillNumber(msg)) throw err;
            const retry = sanitizeZohoDocumentBillNumber(
                `${number}-${Date.now().toString(36).toUpperCase().slice(-4)}`,
            );
            return await post(retry || `${number}-${Date.now()}`.slice(0, 50), { ignoreAuto });
        }
    };

    if (billNumber) {
        try {
            return await postCustom(billNumber, true);
        } catch (err) {
            const msg = String(err?.message || '');
            if (!isZohoBillNumberRuleError(msg)) throw err;
            try {
                return await postCustom(billNumber, false);
            } catch (err2) {
                const msg2 = String(err2?.message || '');
                if (!isZohoBillNumberRuleError(msg2)) throw err2;
                return await post('');
            }
        }
    }

    try {
        return await post('');
    } catch (err) {
        const msg = String(err?.message || '');
        if (!/bill_number/i.test(msg)) throw err;
        throw new Error(
            'Zoho requires a Bill#. Pass the fine ID, utility bill number, or other ERP document id.',
        );
    }
}

/**
 * Upload a file to an existing Zoho Books bill.
 * POST /bills/{bill_id}/attachment (multipart field name: attachment).
 * Allowed: gif, png, jpeg, jpg, bmp, pdf.
 */
export async function uploadBillAttachment(
    billId,
    { buffer, filename = 'attachment.pdf', mimeType = 'application/pdf' } = {},
) {
    const id = String(billId || '').trim();
    if (!id) throw new Error('Bill id is required.');
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Attachment file is empty.');
    }

    const safeName = String(filename || 'attachment.pdf')
        .replace(/[\\"\r\n]/g, '_')
        .trim()
        .slice(0, 200) || 'attachment.pdf';
    const contentType = String(mimeType || 'application/pdf').trim() || 'application/pdf';
    const boundary = `----ZohoBillAttachment${Date.now()}${Math.random().toString(36).slice(2)}`;
    const preamble = Buffer.from(
        `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="attachment"; filename="${safeName}"\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`,
        'utf8',
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([preamble, buffer, epilogue]);

    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();
    const pathname = `/bills/${encodeURIComponent(id)}/attachment`;

    console.log(
        `[ZohoBooks →] POST ${booksApiBase}${pathname}`,
        `org=${organizationId}`,
        `file=${safeName}`,
        `bytes=${buffer.length}`,
    );

    try {
        const response = await axios({
            method: 'post',
            url: `${booksApiBase}${pathname}`,
            params: { organization_id: organizationId },
            data: body,
            headers: {
                Authorization: `Zoho-oauthtoken ${accessToken}`,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': body.length,
            },
            timeout: 90000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
        });

        const responseBody = response.data || {};
        if (Number(responseBody.code) !== 0) {
            throw new Error(responseBody.message || 'Zoho bill attachment upload failed');
        }

        console.log(
            `[ZohoBooks ✓] POST ${pathname} org=${organizationId} attachment="${safeName}"`,
        );
        return responseBody;
    } catch (error) {
        const zohoMessage = error?.response?.data?.message || error?.message;
        console.error(
            `[ZohoBooks ✗] POST ${pathname} org=${organizationId}:`,
            typeof error?.response?.data === 'object'
                ? JSON.stringify(error.response.data)
                : String(zohoMessage || error),
        );
        throw new Error(zohoMessage || 'Zoho bill attachment upload failed');
    }
}

/**
 * Upload a file to an existing Zoho Books expense.
 * POST /expenses/{expense_id}/attachment (multipart field name: attachment).
 * Allowed: gif, png, jpeg, jpg, bmp, pdf, xls, xlsx, doc, docx, txt, csv.
 */
export async function uploadExpenseAttachment(
    expenseId,
    { buffer, filename = 'attachment.pdf', mimeType = 'application/pdf' } = {},
) {
    const id = String(expenseId || '').trim();
    if (!id) throw new Error('Expense id is required.');
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Attachment file is empty.');
    }

    const safeName = String(filename || 'attachment.pdf')
        .replace(/[\\"\r\n]/g, '_')
        .trim()
        .slice(0, 200) || 'attachment.pdf';
    const contentType = String(mimeType || 'application/pdf').trim() || 'application/pdf';
    const boundary = `----ZohoExpenseAttachment${Date.now()}${Math.random().toString(36).slice(2)}`;
    const preamble = Buffer.from(
        `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="attachment"; filename="${safeName}"\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`,
        'utf8',
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([preamble, buffer, epilogue]);

    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();
    const pathname = `/expenses/${encodeURIComponent(id)}/attachment`;

    console.log(
        `[ZohoBooks →] POST ${booksApiBase}${pathname}`,
        `org=${organizationId}`,
        `file=${safeName}`,
        `bytes=${buffer.length}`,
    );

    try {
        const response = await axios({
            method: 'post',
            url: `${booksApiBase}${pathname}`,
            params: { organization_id: organizationId },
            data: body,
            headers: {
                Authorization: `Zoho-oauthtoken ${accessToken}`,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': body.length,
            },
            timeout: 90000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
        });

        const responseBody = response.data || {};
        if (Number(responseBody.code) !== 0) {
            throw new Error(responseBody.message || 'Zoho expense attachment upload failed');
        }

        console.log(
            `[ZohoBooks ✓] POST ${pathname} org=${organizationId} attachment="${safeName}"`,
        );
        return responseBody;
    } catch (error) {
        const zohoMessage = error?.response?.data?.message || error?.message;
        console.error(
            `[ZohoBooks ✗] POST ${pathname} org=${organizationId}:`,
            typeof error?.response?.data === 'object'
                ? JSON.stringify(error.response.data)
                : String(zohoMessage || error),
        );
        throw new Error(zohoMessage || 'Zoho expense attachment upload failed');
    }
}

/** Submit a Draft bill into the Zoho approval flow (orgs with bill approval enabled). */
export async function submitBillForApproval(billId) {
    const id = String(billId || '').trim();
    if (!id) throw new Error('Bill id is required.');

    return requestZohoBooks(`/bills/${encodeURIComponent(id)}/submit`, {
        method: 'post',
        timeout: 30000,
    });
}

/** Approve a submitted bill in Zoho (orgs with bill approval enabled). */
export async function approveBill(billId) {
    const id = String(billId || '').trim();
    if (!id) throw new Error('Bill id is required.');

    return requestZohoBooks(`/bills/${encodeURIComponent(id)}/approve`, {
        method: 'post',
        timeout: 30000,
    });
}

/**
 * Move an API-created bill out of Draft so Accounts can pay it in Zoho.
 * Orgs with bill approval enabled reject status/open (code 21025) until the
 * bill is submitted + approved — do that automatically, then retry open.
 */
export async function markBillAsOpen(billId) {
    const id = String(billId || '').trim();
    if (!id) throw new Error('Bill id is required.');

    try {
        return await requestZohoBooks(`/bills/${encodeURIComponent(id)}/status/open`, {
            method: 'post',
            timeout: 30000,
        });
    } catch (error) {
        if (!/has not been approved/i.test(String(error?.message || ''))) {
            throw error;
        }

        try {
            await submitBillForApproval(id);
        } catch (submitErr) {
            // Already submitted / not needed — continue to approve.
            console.warn('[ZohoBooks] Bill submit skipped:', submitErr?.message || submitErr);
        }
        await approveBill(id);

        try {
            return await requestZohoBooks(`/bills/${encodeURIComponent(id)}/status/open`, {
                method: 'post',
                timeout: 30000,
            });
        } catch (openErr) {
            // Some orgs treat approved bills as open already.
            if (/already|approved/i.test(String(openErr?.message || ''))) {
                return { code: 0, message: 'Bill approved in Zoho.' };
            }
            throw openErr;
        }
    }
}

export async function fetchBillById(billId) {
    const id = String(billId || '').trim();
    if (!id) return null;

    const data = await requestZohoBooks(`/bills/${encodeURIComponent(id)}`, {
        timeout: 30000,
    });

    return data.bill || null;
}

/** GET bill by id, trying VEGA / NNIT org ids when the preferred org misses. */
export async function fetchBillByIdAcrossOrgs(billId, preferredOrgId = '') {
    const id = String(billId || '').trim();
    if (!id) return null;

    const attempts = [
        ...new Set(
            [
                String(preferredOrgId || '').trim(),
                process.env.ZOHO_ORGANIZATION_ID,
                process.env.ZOHO_ORGANIZATION_ID_NNIT,
                process.env.ZOHO_ORGANIZATION_ID_VEGA,
            ]
                .map((value) => String(value || '').trim())
                .filter(Boolean),
        ),
    ];
    const orgTries = attempts.length ? attempts : [''];

    let lastMissing = null;
    for (const orgId of orgTries) {
        try {
            const live = await withZohoOrganization(orgId || null, () => fetchBillById(id));
            if (live) return live;
        } catch (err) {
            // Per-org daily cap. Another organization will not have this bill, and
            // each extra GET still counts against that org's limit.
            if (isZohoBooksRateLimitError(err)) throw err;
            if (isZohoBillMissingError(err)) {
                lastMissing = err;
                continue;
            }
            lastMissing = lastMissing || err;
        }
    }
    if (lastMissing && orgTries.length === 1) throw lastMissing;
    return null;
}

export function isZohoBooksRateLimitError(err) {
    const message = String(err?.message || err || '');
    const zohoCode = Number(err?.zohoCode ?? err?.response?.data?.code);
    return (
        /exceeded the maximum|rate limit|too many requests/i.test(message) ||
        zohoCode === 43 ||
        zohoCode === 44 ||
        zohoCode === 45
    );
}

const zohoOrgCooldown = new Map();

/** Code 45 is Zoho's own daily allowance. Do not add an ERP lock on top of it. */
export function zohoRateLimitHoldMs(message, zohoCode) {
    const code = Number(zohoCode);
    if (code === 45 || /call rate limit of\s*[\d,]+|5[,.]?000/i.test(String(message || ''))) {
        return 0;
    }
    return 70 * 1000;
}

export function noteZohoOrganizationRateLimit(organizationId, message, zohoCode, now = Date.now()) {
    const id = String(organizationId || '').trim();
    if (!id) return '';
    const hold = zohoRateLimitHoldMs(message, zohoCode);
    const text = hold > 5 * 60 * 1000
        ? 'Zoho has used this organization\'s 5,000 API calls. Chart of Accounts will load again after that allowance resets.'
        : 'Zoho rate limit reached — wait about a minute, then retry loading Chart of Accounts.';
    const until = now + hold;
    const prev = zohoOrgCooldown.get(id);
    if (!prev || until > prev.until) zohoOrgCooldown.set(id, { until, message: text });
    return text;
}

export function zohoOrganizationRateLimitMessage(organizationId, now = Date.now()) {
    const id = String(organizationId || '').trim();
    const row = id ? zohoOrgCooldown.get(id) : null;
    if (!row || row.until <= now) {
        if (id && row) zohoOrgCooldown.delete(id);
        return '';
    }
    return row.message;
}

export function clearZohoOrganizationRateLimit(organizationId) {
    const id = String(organizationId || '').trim();
    if (id) zohoOrgCooldown.delete(id);
}

export function isZohoBillMissingError(err) {
    return /does not exist/i.test(String(err?.message || err || ''));
}

export async function fetchExpenseById(expenseId) {
    const id = String(expenseId || '').trim();
    if (!id) return null;

    const data = await requestZohoBooks(`/expenses/${encodeURIComponent(id)}`, {
        timeout: 30000,
    });

    return data.expense || null;
}

export async function updateBill(billId, payload = {}) {
    const id = String(billId || '').trim();
    if (!id) throw new Error('Bill id is required.');

    const response = await requestZohoBooks(`/bills/${encodeURIComponent(id)}`, {
        method: 'put',
        data: payload,
        timeout: 30000,
    });

    return response.bill || response;
}

export async function createExpense(payload = {}) {
    const response = await requestZohoBooks('/expenses', {
        method: 'post',
        data: payload,
        timeout: 30000,
    });

    return response.expense || response;
}

/**
 * Zoho Books → Banking → Add Transaction (e.g. Expense Refund / Money In).
 * POST /banktransactions
 */
export async function createBankTransaction(payload = {}) {
    const response = await requestZohoBooks('/banktransactions', {
        method: 'post',
        data: payload,
        timeout: 30000,
    });

    return (
        response.banktransaction ||
        response.bank_transaction ||
        response.transaction ||
        response
    );
}

/**
 * Best-effort attachment upload for a Banking transaction (Expense Refund).
 * POST /banktransactions/{id}/attachment — soft-fail if Zoho org does not support it.
 */
export async function uploadBankTransactionAttachment(
    transactionId,
    { buffer, filename = 'attachment.pdf', mimeType = 'application/pdf' } = {},
) {
    const id = String(transactionId || '').trim();
    if (!id) throw new Error('Bank transaction id is required.');
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Attachment file is empty.');
    }

    const safeName = String(filename || 'attachment.pdf')
        .replace(/[\\"\r\n]/g, '_')
        .trim()
        .slice(0, 200) || 'attachment.pdf';
    const contentType = String(mimeType || 'application/pdf').trim() || 'application/pdf';
    const boundary = `----ZohoBankTxnAttachment${Date.now()}${Math.random().toString(36).slice(2)}`;
    const preamble = Buffer.from(
        `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="attachment"; filename="${safeName}"\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`,
        'utf8',
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([preamble, buffer, epilogue]);

    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();
    const pathname = `/banktransactions/${encodeURIComponent(id)}/attachment`;

    try {
        const response = await axios({
            method: 'post',
            url: `${booksApiBase}${pathname}`,
            params: { organization_id: organizationId },
            data: body,
            headers: {
                Authorization: `Zoho-oauthtoken ${accessToken}`,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': body.length,
            },
            timeout: 90000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
        });

        const responseBody = response.data || {};
        if (Number(responseBody.code) !== 0 && responseBody.code != null) {
            throw new Error(responseBody.message || 'Zoho bank transaction attachment upload failed');
        }
        return responseBody;
    } catch (error) {
        const zohoMessage = error?.response?.data?.message || error?.message;
        throw new Error(zohoMessage || 'Zoho bank transaction attachment upload failed');
    }
}

export async function createVendor(payload = {}) {
    const response = await requestZohoBooks('/contacts', {
        method: 'post',
        data: payload,
        timeout: 30000,
    });

    return response.contact || response;
}

export async function fetchCustomerInvoices(customerId) {
    const id = String(customerId || '').trim();
    if (!id) return [];
    return fetchAllZohoBooksRows('/invoices', 'invoices', {
        params: { customer_id: id },
        timeout: 60000,
        maxPages: 10,
    });
}

export async function fetchVendorBills({ vendorId } = {}) {
    const params = {
        status: 'unpaid',
    };

    if (vendorId) {
        params.vendor_id = String(vendorId).trim();
    }

    // All unpaid bills for this vendor (every Zoho page).
    return fetchAllZohoBooksRows('/bills', 'bills', {
        params,
        timeout: 60000,
    });
}

export async function fetchBills(query = {}) {
    const params = {};
    const status = String(query.status || '').trim();
    const vendorId = String(query.vendor_id || query.vendorId || '').trim();

    if (status) params.status = status;
    if (vendorId) params.vendor_id = vendorId;

    // Full bill list from Zoho — all pages.
    const result = await fetchPaginatedZohoBooks('/bills', 'bills', {
        params,
        perPage: 200,
        timeout: 60000,
    });

    return {
        data: result.rows,
        meta: {
            count: result.rows.length,
            hasMore: result.hasMore,
            pageCount: result.pageCount,
            source: 'zoho',
        },
    };
}

/** Search bills by any text Zoho indexes, including the Serial No. custom field. */
export async function searchZohoBillsByText(text) {
    const query = String(text || '').trim();
    if (!query) return [];
    try {
        const chunk = await fetchZohoBooksChunk('/bills', 'bills', {
            params: { search_text: query },
            startPage: 1,
            maxRows: 15,
            perPage: 15,
            timeout: 15000,
        });
        return chunk.rows || [];
    } catch (err) {
        console.warn('[searchZohoBillsByText]', err?.message || err);
        return [];
    }
}

/** Targeted lookup by Zoho bill_number and/or reference_number (vendor invoice). */
export async function searchZohoBillsByNumber(billNumber) {
    const number = String(billNumber || '').trim();
    if (!number) return [];

    const seen = new Map();
    const queries = [{ bill_number: number }, { reference_number: number }];
    for (const params of queries) {
        try {
            const chunk = await fetchZohoBooksChunk('/bills', 'bills', {
                params,
                startPage: 1,
                maxRows: 25,
                perPage: 25,
                timeout: 15000,
            });
            for (const row of chunk.rows || []) {
                const id = String(row?.bill_id || row?.id || '').trim();
                if (id && !seen.has(id)) seen.set(id, row);
            }
        } catch (err) {
            console.warn('[searchZohoBillsByNumber]', err?.message || err);
        }
    }
    return [...seen.values()];
}

function isOpenVendorExpense(expense) {
    if (!expense || typeof expense !== 'object') return false;

    const status = String(expense.status || '').toLowerCase().replace(/\s+/g, '_');
    if (['reimbursed', 'invoiced', 'void', 'deleted'].includes(status)) return false;

    const balance = Number(expense.balance);
    if (Number.isFinite(balance)) {
        return balance > 0;
    }

    const total = Number(expense.total ?? expense.bcy_total ?? expense.amount) || 0;
    if (total <= 0) return false;

    // Zoho often omits balance on open/unbilled expenses — still payable against the vendor.
    return Boolean(String(expense.vendor_id || '').trim());
}

export async function fetchVendorExpenses({ vendorId } = {}) {
    const id = String(vendorId || '').trim();
    if (!id) return [];

    try {
        // Prefer unbilled/open expenses; fall back to all vendor expenses if filter unsupported.
        let expenses = [];
        try {
            expenses = await fetchAllZohoBooksRows('/expenses', 'expenses', {
                params: {
                    vendor_id: id,
                    filter_by: 'Status.Unbilled',
                },
                timeout: 60000,
            });
        } catch {
            expenses = [];
        }

        if (!expenses.length) {
            expenses = await fetchAllZohoBooksRows('/expenses', 'expenses', {
                params: {
                    vendor_id: id,
                },
                timeout: 60000,
            });
        }

        return expenses.filter(isOpenVendorExpense);
    } catch (error) {
        const message = String(error?.message || '');
        if (/not authorized|invalid oauth scope/i.test(message)) {
            console.warn('[ZohoVendorExpenses] Expenses scope missing — reconnect Zoho with ZohoBooks.expenses.READ');
            return [];
        }
        throw error;
    }
}

export async function fetchExpenses(query = {}) {
    const params = {};
    const vendorId = String(query.vendor_id || query.vendorId || '').trim();
    const filterBy = String(query.filter_by || query.filterBy || '').trim();
    const status = String(query.status || '').trim();

    if (vendorId) params.vendor_id = vendorId;
    if (filterBy) params.filter_by = filterBy;
    if (status) params.status = status;

    // Full expense list from Zoho — all pages.
    const result = await fetchPaginatedZohoBooks('/expenses', 'expenses', {
        params,
        perPage: 200,
        timeout: 60000,
    });

    return {
        data: result.rows,
        meta: {
            count: result.rows.length,
            hasMore: result.hasMore,
            pageCount: result.pageCount,
            source: 'zoho',
        },
    };
}

export async function fetchExpensesChunk(query = {}, { startPage = 1, maxRows = 400 } = {}) {
    const params = {};
    const vendorId = String(query.vendor_id || query.vendorId || '').trim();
    const filterBy = String(query.filter_by || query.filterBy || '').trim();
    const status = String(query.status || '').trim();

    if (vendorId) params.vendor_id = vendorId;
    if (filterBy) params.filter_by = filterBy;
    if (status) params.status = status;

    return fetchZohoBooksChunk('/expenses', 'expenses', {
        params,
        startPage,
        maxRows,
        timeout: 60000,
    });
}

export async function fetchPurchaseOrdersByStatus(filterBy) {
    return fetchAllZohoBooksRows('/purchaseorders', 'purchaseorders', {
        params: { filter_by: filterBy },
        timeout: 30000,
        perPage: 200,
    });
}

function wrapPurchaseOrderAuthError(error) {
    const message = String(error?.message || '');
    if (/not authorized|unauthorized|invalid oauth scope|code.?57|permission|access denied/i.test(message)) {
        return new Error(
            'Zoho blocked this purchase order. This is not the ERP project manager, accounts, or purchase officer check. Reconnect Zoho, sign in as a Zoho user who can create purchase orders, and accept ZohoBooks.purchaseorders.CREATE. Then click Create in Zoho again.',
        );
    }
    return error instanceof Error ? error : new Error(message || 'Zoho could not create the purchase order');
}

export async function searchZohoItems(text) {
    const query = String(text || '').trim();
    if (!query) return [];
    const data = await requestZohoBooks('/items', {
        params: { search_text: query.slice(0, 100), status: 'active' },
        timeout: 30000,
    });
    return Array.isArray(data.items) ? data.items : [];
}

export async function updateZohoItem(itemId, payload = {}) {
    const id = String(itemId || '').trim();
    if (!id) throw new Error('Zoho item id is required.');
    const data = await requestZohoBooks(`/items/${encodeURIComponent(id)}`, {
        method: 'put',
        data: payload,
        timeout: 30000,
    });
    return data.item || data;
}

export async function createZohoItem(payload = {}) {
    const data = await requestZohoBooks('/items', {
        method: 'post',
        data: payload,
        timeout: 30000,
    });
    return data.item || data;
}

export async function fetchPurchaseOrder(purchaseOrderId) {
    const id = String(purchaseOrderId || '').trim();
    if (!id) return null;
    const data = await requestZohoBooks(`/purchaseorders/${encodeURIComponent(id)}`, { timeout: 20000 });
    return data.purchaseorder || data;
}

export async function updatePurchaseOrder(purchaseOrderId, payload = {}) {
    const id = String(purchaseOrderId || '').trim();
    if (!id) throw new Error('Purchase order id is required.');
    try {
        const response = await requestZohoBooks(`/purchaseorders/${encodeURIComponent(id)}`, {
            method: 'put',
            data: payload,
            timeout: 30000,
        });
        return response.purchaseorder || response;
    } catch (error) {
        throw wrapPurchaseOrderAuthError(error);
    }
}

export async function fetchPurchaseOrderPdf(purchaseOrderId) {
    const id = String(purchaseOrderId || '').trim();
    if (!id) throw new Error('Purchase order id is required.');
    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();
    const response = await axios({
        method: 'get',
        url: `${booksApiBase}/purchaseorders/${encodeURIComponent(id)}`,
        params: { organization_id: organizationId, accept: 'pdf' },
        headers: {
            Authorization: `Zoho-oauthtoken ${accessToken}`,
            Accept: 'application/pdf',
        },
        responseType: 'arraybuffer',
        timeout: 60000,
        validateStatus: () => true,
    });
    const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
    const buffer = Buffer.from(response.data || []);
    if (response.status >= 400 || !contentType.includes('pdf')) {
        let message = 'Zoho did not return a PDF for this purchase order.';
        try {
            const parsed = JSON.parse(buffer.toString('utf8'));
            if (parsed?.message) message = parsed.message;
        } catch {
            /* keep default */
        }
        throw new Error(message);
    }
    const disposition = String(response.headers?.['content-disposition'] || '');
    const match = disposition.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
    const rawName = match?.[1] ? decodeURIComponent(match[1].replace(/"/g, '')) : '';
    return { buffer, filename: rawName || `Purchase-order-${id}.pdf`, contentType: 'application/pdf' };
}

export async function createPurchaseOrder(payload = {}, requestParams = {}) {
    try {
        const { grantedScope } = await getBooksRequestContext();
        if (tokenHasScope(grantedScope, 'ZohoBooks.purchaseorders.CREATE') === false) {
            throw wrapPurchaseOrderAuthError(new Error('not authorized: missing ZohoBooks.purchaseorders.CREATE'));
        }
        const response = await requestZohoBooks('/purchaseorders', {
            method: 'post',
            data: payload,
            params: requestParams,
            timeout: 30000,
        });
        return response.purchaseorder || response;
    } catch (error) {
        throw wrapPurchaseOrderAuthError(error);
    }
}

export async function fetchLocation(locationId) {
    const id = String(locationId || '').trim();
    if (!id) return null;
    const data = await requestZohoBooks(`/locations/${encodeURIComponent(id)}`, { timeout: 30000 });
    return data.location || data;
}

export async function fetchBillsChunk(query = {}, { startPage = 1, maxRows = 400 } = {}) {
    const params = {};
    const status = String(query.status || '').trim();
    const vendorId = String(query.vendor_id || query.vendorId || '').trim();

    if (status) params.status = status;
    if (vendorId) params.vendor_id = vendorId;

    return fetchZohoBooksChunk('/bills', 'bills', {
        params,
        startPage,
        maxRows,
        timeout: 60000,
    });
}

export async function fetchVendorPaymentsChunk(params = {}, { startPage = 1, maxRows = 400 } = {}) {
    const allowedParams = [
        'vendor_name',
        'reference_number',
        'payment_number',
        'date',
        'date_start',
        'date_end',
        'payment_mode',
        'vendor_id',
        'bill_id',
        'description',
        'filter_by',
        'search_text',
        'sort_column',
    ];
    const cleanParams = {};

    allowedParams.forEach((key) => {
        const value = params?.[key];
        if (value !== undefined && value !== null && String(value).trim() !== '') {
            cleanParams[key] = String(value).trim();
        }
    });

    return fetchZohoBooksChunk('/vendorpayments', 'vendorpayments', {
        params: cleanParams,
        startPage,
        maxRows,
        timeout: 60000,
    });
}

export async function fetchVendorsChunk({ startPage = 1, maxRows = 400 } = {}) {
    const config = getZohoConfig();
    assertBooksConfig(config);
    const organizationId = getZohoOrganizationId();

    const stored = (await readZohoTokens(organizationId)) || {};
    const booksApiBase = resolveBooksApiBase(config, stored);
    const accessToken = await getAccessToken();
    const vendors = [];
    let page = Math.max(1, Number(startPage) || 1);
    const limit = Math.max(1, Number(maxRows) || 400);
    let hasMore = true;

    while (hasMore && vendors.length < limit) {
        let response;
        try {
            response = await axios.get(`${booksApiBase}/vendors`, {
                params: {
                    organization_id: organizationId,
                    page,
                    per_page: 200,
                },
                headers: {
                    Authorization: `Zoho-oauthtoken ${accessToken}`,
                },
                timeout: 30000,
            });
        } catch (error) {
            const zohoMessage = error?.response?.data?.message;
            throw new Error(zohoMessage || error?.message || 'Failed to fetch vendors from Zoho Books');
        }

        const data = response.data || {};
        if (Number(data.code) !== 0) {
            throw new Error(data.message || 'Failed to fetch vendors from Zoho Books');
        }

        const pageVendors = extractZohoContactPage(data, 'vendor');
        vendors.push(...pageVendors);

        hasMore = Boolean(data.page_context?.has_more_page);
        page += 1;

        if (!pageVendors.length) {
            hasMore = false;
            break;
        }
    }

    const rows = vendors.slice(0, limit);
    const truncated = vendors.length > limit;

    return {
        rows,
        hasMore: Boolean(hasMore || truncated),
        nextPage: hasMore || truncated ? page : null,
    };
}

/**
 * Full Zoho Chart of Accounts (every account Zoho returns for the org).
 * Used by Payments Made Paid Through and Fine Payable dropdowns.
 *
 * Zoho quirks (verified against Books API):
 * - `AccountType.All` omits most expense/income accounts (e.g. "Vehicle Fines").
 * - `AccountType.Active` / unfiltered list can also miss expense accounts that
 *   still appear under `AccountType.Expense`. Merge type filters + Active/Inactive.
 *
 * Rate-limit safe: cached per org, filters run sequentially (not 8× parallel).
 *
 * @param {{ includeInactive?: boolean }} [options]
 */
const paymentAccountsCache = new Map();
const paymentAccountsInflight = new Map();
const PAYMENT_ACCOUNTS_CACHE_TTL_MS = 10 * 60 * 1000;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function coaDiskPath(organizationId, includeInactive) {
    const id = String(organizationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
    return path.join(process.cwd(), 'data', `zoho-coa-${id}-${includeInactive ? 'all' : 'active'}.json`);
}

async function readCoaDiskRecord(organizationId, includeInactive) {
    try {
        const parsed = JSON.parse(await fs.readFile(coaDiskPath(organizationId, includeInactive), 'utf8'));
        return {
            at: Number(parsed?.at) || 0,
            rows: Array.isArray(parsed?.rows) ? parsed.rows : [],
        };
    } catch {
        return { at: 0, rows: [] };
    }
}

async function readCoaDisk(organizationId, includeInactive) {
    const record = await readCoaDiskRecord(organizationId, includeInactive);
    return record.rows;
}

function isCoaCacheFresh(at) {
    return Boolean(at) && Date.now() - Number(at) < PAYMENT_ACCOUNTS_CACHE_TTL_MS;
}

async function writeCoaDisk(organizationId, includeInactive, rows) {
    try {
        const filePath = coaDiskPath(organizationId, includeInactive);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, JSON.stringify({ at: Date.now(), rows }));
    } catch (error) {
        console.warn('[ZohoPaymentAccounts] Could not save Chart of Accounts cache:', error?.message || error);
    }
}

function rememberCoa(cacheKey, rows, at = Date.now()) {
    if (!rows?.length) return [];
    paymentAccountsCache.set(cacheKey, { at: Number(at) || Date.now(), rows });
    return rows;
}

async function savedCoaRows(cacheKey, organizationId, includeInactive, memoryRows) {
    if (memoryRows?.length) return rememberCoa(cacheKey, memoryRows);
    const disk = await readCoaDiskRecord(organizationId, includeInactive);
    if (disk.rows.length) {
        console.warn(
            `[ZohoPaymentAccounts] Using saved Chart of Accounts (${disk.rows.length} rows) org=${organizationId}`,
        );
        return rememberCoa(cacheKey, disk.rows, disk.at);
    }
    return [];
}

/**
 * @param {{ includeInactive?: boolean, refresh?: boolean }} [options]
 */
export async function fetchPaymentAccounts(options = {}) {
    const includeInactive = Boolean(options.includeInactive);
    const refresh = Boolean(options.refresh);
    const organizationId = String(getZohoOrganizationId() || '').trim() || 'default';
    const cacheKey = `${organizationId}:${includeInactive ? 'all' : 'active'}`;
    const cached = paymentAccountsCache.get(cacheKey);
    if (!refresh && cached?.rows?.length && isCoaCacheFresh(cached.at)) {
        return cached.rows;
    }

    const disk = await readCoaDiskRecord(organizationId, includeInactive);
    if (!refresh && disk.rows.length && isCoaCacheFresh(disk.at)) {
        return rememberCoa(cacheKey, disk.rows, disk.at);
    }

    if (zohoOrganizationRateLimitMessage(organizationId)) {
        const saved = await savedCoaRows(cacheKey, organizationId, includeInactive, cached?.rows || disk.rows);
        if (saved.length) return saved;
        const error = new Error(zohoOrganizationRateLimitMessage(organizationId));
        error.code = 429;
        error.zohoCode = 45;
        throw error;
    }

    const inflight = paymentAccountsInflight.get(cacheKey);
    if (inflight && !refresh) return inflight;
    if (inflight && refresh) {
        try {
            await inflight;
        } catch {
            // Continue with a live reload so a newly added Zoho account can appear.
        }
    }

    const job = loadPaymentAccounts(organizationId, includeInactive, cacheKey, cached)
        .finally(() => paymentAccountsInflight.delete(cacheKey));
    paymentAccountsInflight.set(cacheKey, job);
    return job;
}

async function loadPaymentAccounts(organizationId, includeInactive, cacheKey, cached) {
    const fetchByFilter = async (filterBy) => {
        try {
            return await fetchAllZohoBooksRows('/chartofaccounts', 'chartofaccounts', {
                params: filterBy ? { filter_by: filterBy } : {},
                maxPages: Infinity,
                timeout: 90000,
            });
        } catch (err) {
            const message = String(err?.message || err);
            console.warn(
                `[ZohoPaymentAccounts] CoA fetch failed (${filterBy || 'no filter'}):`,
                message,
            );
            const error = new Error(message);
            error.filterBy = filterBy || 'none';
            error.zohoCode = err?.zohoCode;
            error.code = err?.code;
            throw error;
        }
    };

    // Never rely on AccountType.All — it is incomplete in Zoho Books.
    // Sequential order: broad Active first, then Expense (often missing from Active), then rest.
    const filters = [
        'AccountType.Active',
        'AccountType.Expense',
        'AccountType.Asset',
        'AccountType.Liability',
        'AccountType.Equity',
        'AccountType.Income',
    ];
    if (includeInactive) {
        filters.push('AccountType.Inactive');
    }

    const byId = new Map();
    const errors = [];

    for (let i = 0; i < filters.length; i += 1) {
        const filterBy = filters[i];
        try {
            if (i > 0) await sleep(350);
            const page = await fetchByFilter(filterBy);
            (page || []).forEach((account) => {
                const id = String(account?.account_id || account?.id || '').trim();
                if (!id) return;
                if (!includeInactive) {
                    const status = String(account?.status || account?.is_active || '')
                        .toLowerCase()
                        .trim();
                    if (status === 'inactive' || status === 'false' || account?.is_active === false) {
                        return;
                    }
                }
                byId.set(id, account);
            });
        } catch (err) {
            errors.push(err);
            // One blocked call is enough. Further filters and retries only spend more of the allowance.
            if (isZohoBooksRateLimitError(err)) break;
        }
    }

    const rows = [...byId.values()].sort((a, b) => {
        const typeA = String(a.account_type_formatted || a.account_type || '').toLowerCase();
        const typeB = String(b.account_type_formatted || b.account_type || '').toLowerCase();
        if (typeA !== typeB) return typeA.localeCompare(typeB);
        const nameA = String(a.account_name || a.name || '').toLowerCase();
        const nameB = String(b.account_name || b.name || '').toLowerCase();
        return nameA.localeCompare(nameB);
    });

    if (rows.length) {
        rememberCoa(cacheKey, rows);
        await writeCoaDisk(organizationId, includeInactive, rows);
        const fineHits = rows.filter((a) =>
            /fine/i.test(`${a.account_name || ''} ${a.account_code || ''}`),
        ).length;
        console.log(
            `[ZohoPaymentAccounts] Loaded ${rows.length} Chart of Accounts row(s) org=${organizationId}` +
                (includeInactive ? ' (incl. inactive)' : '') +
                (fineHits ? `, ${fineHits} name-match "fine"` : '') +
                (errors.length ? ` (${errors.length} filter error(s))` : ''),
        );
        return rows;
    }

    const saved = await savedCoaRows(cacheKey, organizationId, includeInactive, cached?.rows);
    if (saved.length) return saved;

    const firstError = errors[0]?.message || 'Chart of Accounts returned 0 accounts';
    console.warn(`[ZohoPaymentAccounts] Chart of Accounts returned 0 accounts org=${organizationId}:`, firstError);
    const rateLimited = isZohoBooksRateLimitError(errors[0] || { message: firstError });
    const emptyError = new Error(
        rateLimited
            ? (zohoOrganizationRateLimitMessage(organizationId) || firstError)
            : /invalid_code|not connected|refresh_token/i.test(firstError)
              ? `Zoho is not connected for this organization. Re-authorize via Zoho connections (${organizationId}).`
              : firstError,
    );
    emptyError.code = rateLimited ? 429 : 502;
    emptyError.zohoCode = errors[0]?.zohoCode;
    throw emptyError;
}

/**
 * Chart of Accounts for Bills / Utility Bills / Expenses / Payments.
 * Same complete Zoho CoA source as Fine Payable & Payments Made (fetchPaymentAccounts).
 * Keeps Zoho bill-line exclusions (cash/bank/AP/AR) so bill create does not break.
 */
export async function fetchBillExpenseAccounts(options = {}) {
    const accounts = await fetchPaymentAccounts({
        includeInactive: true,
        refresh: Boolean(options.refresh),
    });

    // Match Zoho Books' bill Item Table: full CoA except payment & control accounts.
    return accounts.filter((account) => {
        const type = String(account?.account_type || account?.account_type_formatted || '').toLowerCase();
        return !/cash|bank|credit card|undeposited|accounts payable|accounts receivable/.test(type);
    });
}

/**
 * Zoho Books → Banking list (bank / cash / credit card / payment clearing).
 * Same accounts shown on Banking Overview — not the full Chart of Accounts.
 */
const bankAccountsCache = new Map();
const BANK_ACCOUNTS_CACHE_TTL_MS = 10 * 60 * 1000;

export async function fetchBankAccounts({ includeInactive = false } = {}) {
    const organizationId = String(getZohoOrganizationId() || '').trim() || 'default';
    const cacheKey = `${organizationId}:${includeInactive ? 'all' : 'active'}`;
    const cached = bankAccountsCache.get(cacheKey);
    if (cached?.rows?.length) {
        return cached.rows;
    }
    const disk = await readSupportDisk(`bank-${includeInactive ? 'all' : 'active'}`, organizationId);
    if (disk.length) {
        bankAccountsCache.set(cacheKey, { at: Date.now(), rows: disk });
        return disk;
    }

    const filters = includeInactive
        ? ['Status.All', 'Status.Active', 'Status.Inactive']
        : ['Status.Active', 'Status.All'];

    const byId = new Map();
    const authErrors = [];
    for (const filterBy of filters) {
        try {
            const rows = await fetchAllZohoBooksRows('/bankaccounts', 'bankaccounts', {
                params: { filter_by: filterBy, sort_column: 'account_name' },
                maxPages: Infinity,
                timeout: 90000,
            });
            for (const row of Array.isArray(rows) ? rows : []) {
                const id = String(row?.account_id || row?.accountId || row?.id || '').trim();
                if (!id) continue;
                if (!byId.has(id)) byId.set(id, row);
            }
            if (byId.size > 0 && !includeInactive) break;
        } catch (err) {
            const message = String(err?.message || err);
            console.warn(
                `[ZohoBankAccounts] Fetch failed (${filterBy}):`,
                message,
            );
            if (/not authorized|unauthorized|code.?57/i.test(message)) {
                authErrors.push(message);
            }
        }
    }

    const rows = [...byId.values()].sort((a, b) =>
        String(a?.account_name || a?.accountName || '').localeCompare(
            String(b?.account_name || b?.accountName || ''),
        ),
    );

    if (rows.length) {
        bankAccountsCache.set(cacheKey, { at: Date.now(), rows });
        await writeSupportDisk(`bank-${includeInactive ? 'all' : 'active'}`, organizationId, rows);
        return rows;
    }

    // Banking module is separate from Chart of Accounts — do not fall back to CoA.
    if (authErrors.length) {
        throw new Error(
            'You are not authorized to perform this operation. Reconnect Zoho with ZohoBooks.banking.READ.',
        );
    }

    return rows;
}

export async function fetchVendorContact(vendorId) {
    const id = String(vendorId || '').trim();
    if (!id) return null;

    const data = await requestZohoBooks(`/contacts/${encodeURIComponent(id)}`, {
        timeout: 30000,
    });

    return data.contact || null;
}

/** Org currencies (GET /settings/currencies) — used to look up the AED currency_id. */
export async function fetchZohoCurrencies() {
    const data = await requestZohoBooks('/settings/currencies', { timeout: 30000 });
    return Array.isArray(data.currencies) ? data.currencies : [];
}

/** Org taxes (GET /settings/taxes) — used by Record Expense. */
export async function fetchZohoTaxes() {
    const organizationId = String(getZohoOrganizationId() || '').trim() || 'default';
    const cached = await readSupportDisk('taxes', organizationId);
    if (cached.length) return cached;

    try {
        const data = await requestZohoBooks('/settings/taxes', { timeout: 30000 });
        const rows = Array.isArray(data.taxes) ? data.taxes : Array.isArray(data.tax) ? data.tax : [];
        if (rows.length) await writeSupportDisk('taxes', organizationId, rows);
        return rows;
    } catch (err) {
        console.warn('[ZohoTaxes] Failed to load taxes:', err?.message || err);
        return [];
    }
}

/**
 * Reporting tags + options for Associate Tags on expenses.
 * GET /reportingtags then GET /reportingtags/{id}/options/all per active tag.
 */
export async function fetchZohoReportingTags() {
    const organizationId = String(getZohoOrganizationId() || '').trim() || 'default';
    const cached = await readSupportDisk('reporting-tags', organizationId);
    if (cached.length) return cached;

    try {
        const data = await requestZohoBooks('/reportingtags', { timeout: 30000 });
        const tags = Array.isArray(data.reporting_tags) ? data.reporting_tags : [];
        const activeTags = tags.filter(
            (tag) => tag && tag.is_active !== false && tag.is_draft !== true,
        );

        const withOptions = await Promise.all(
            activeTags.map(async (tag) => {
                const tagId = String(tag.tag_id || tag.id || '').trim();
                if (!tagId) return null;
                try {
                    const optData = await requestZohoBooks(
                        `/reportingtags/${encodeURIComponent(tagId)}/options/all`,
                        {
                            params: { tag_id: tagId, show_untagged: false },
                            timeout: 30000,
                        },
                    );
                    const rawOptions = Array.isArray(optData.results)
                        ? optData.results
                        : Array.isArray(optData.options)
                          ? optData.options
                          : Array.isArray(optData.reporting_tag?.options)
                            ? optData.reporting_tag.options
                            : [];
                    const options = rawOptions
                        .map((opt) => {
                            const optionId = String(
                                opt?.option_id || opt?.tag_option_id || opt?.id || '',
                            ).trim();
                            if (!optionId || optionId === 'untagged') return null;
                            if (opt?.is_active === false) return null;
                            return {
                                option_id: optionId,
                                option_name: String(
                                    opt?.option_name || opt?.tag_option_name || optionId,
                                ).trim(),
                                depth: Number(opt?.depth) || 0,
                            };
                        })
                        .filter(Boolean);

                    return {
                        tag_id: tagId,
                        tag_name: String(tag.tag_name || tag.name || tagId).trim(),
                        is_mandatory: Boolean(tag.is_mandatory),
                        tag_order: Number(tag.tag_order) || 0,
                        options,
                    };
                } catch (err) {
                    console.warn(
                        `[ZohoReportingTags] Options failed for ${tagId}:`,
                        err?.message || err,
                    );
                    return {
                        tag_id: tagId,
                        tag_name: String(tag.tag_name || tag.name || tagId).trim(),
                        is_mandatory: Boolean(tag.is_mandatory),
                        tag_order: Number(tag.tag_order) || 0,
                        options: [],
                    };
                }
            }),
        );

        const rows = withOptions
            .filter(Boolean)
            .sort((a, b) => (a.tag_order || 0) - (b.tag_order || 0));
        if (rows.length) await writeSupportDisk('reporting-tags', organizationId, rows);
        return rows;
    } catch (err) {
        console.warn('[ZohoReportingTags] Failed to load tags:', err?.message || err);
        return [];
    }
}

/**
 * Change a contact's currency (PUT /contacts/{id}).
 * Zoho rejects this when the contact already has transactions in the old currency.
 */
export async function updateContactCurrency(contactId, currencyId) {
    const id = String(contactId || '').trim();
    const currency = String(currencyId || '').trim();
    if (!id) throw new Error('Contact id is required.');
    if (!currency) throw new Error('Currency id is required.');

    const data = await requestZohoBooks(`/contacts/${encodeURIComponent(id)}`, {
        method: 'put',
        data: { currency_id: currency },
        timeout: 30000,
    });
    return data.contact || null;
}

export async function fetchVendorComments(vendorId) {
    const id = String(vendorId || '').trim();
    if (!id) return [];

    const data = await requestZohoBooks(`/contacts/${encodeURIComponent(id)}/comments`, {
        timeout: 30000,
    });

    return Array.isArray(data.contact_comments) ? data.contact_comments : [];
}

export async function createVendorComment(vendorId, description) {
    const id = String(vendorId || '').trim();
    const text = String(description || '').trim();
    if (!id) throw new Error('Vendor id is required.');
    if (!text) throw new Error('Comment text is required.');

    const data = await requestZohoBooks(`/contacts/${encodeURIComponent(id)}/comments`, {
        method: 'post',
        data: { description: text },
        timeout: 30000,
    });

    return data.contact_comment || data.comment || data;
}

export async function fetchBillComments(billId) {
    const id = String(billId || '').trim();
    if (!id) return [];

    const data = await requestZohoBooks(`/bills/${encodeURIComponent(id)}/comments`, {
        timeout: 30000,
    });

    return Array.isArray(data.comments) ? data.comments : [];
}

export async function createBillComment(billId, description) {
    const id = String(billId || '').trim();
    const text = String(description || '').trim();
    if (!id) throw new Error('Bill id is required.');
    if (!text) throw new Error('Comment text is required.');

    const data = await requestZohoBooks(`/bills/${encodeURIComponent(id)}/comments`, {
        method: 'post',
        data: { description: text },
        timeout: 30000,
    });

    return data.comment || data;
}

function collectLocationsFromRows(rows = []) {
    const byId = new Map();

    rows.forEach((row) => {
        const id = String(row?.location_id || row?.branch_id || '').trim();
        const name = String(row?.location_name || row?.branch_name || '').trim();
        if (!id || byId.has(id)) return;
        byId.set(id, {
            location_id: id,
            location_name: name || id,
            is_primary: false,
            is_location_active: true,
        });
    });

    return Array.from(byId.values());
}

async function fetchLocationsFromRecords() {
    const byId = new Map();

    const merge = (rows) => {
        collectLocationsFromRows(rows).forEach((location) => {
            if (!byId.has(location.location_id)) {
                byId.set(location.location_id, location);
            }
        });
    };

    const attempts = [
        {
            label: 'payments',
            pathname: '/vendorpayments',
            key: 'vendorpayments',
            params: { page: 1, per_page: 200, sort_column: 'created_time' },
        },
        {
            label: 'bills',
            pathname: '/bills',
            key: 'bills',
            params: { page: 1, per_page: 200 },
        },
        {
            label: 'vendors',
            pathname: '/contacts',
            key: 'contacts',
            params: { contact_type: 'vendor', page: 1, per_page: 200 },
        },
    ];

    await Promise.all(
        attempts.map(async ({ label, pathname, key, params }) => {
            try {
                const data = await requestZohoBooks(pathname, { params, timeout: 30000 });
                const rows = Array.isArray(data?.[key])
                    ? data[key]
                    : Array.isArray(data?.vendors)
                      ? data.vendors
                      : [];
                merge(rows);
            } catch (error) {
                console.warn(`[ZohoLocations] ${label} fallback failed:`, error?.message || error);
            }
        }),
    );

    return Array.from(byId.values());
}

function supportDiskPath(kind, organizationId) {
    const id = String(organizationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
    return path.join(process.cwd(), 'data', `zoho-${kind}-${id}.json`);
}

async function readSupportDisk(kind, organizationId) {
    try {
        const parsed = JSON.parse(await fs.readFile(supportDiskPath(kind, organizationId), 'utf8'));
        return Array.isArray(parsed?.rows) ? parsed.rows : [];
    } catch {
        return [];
    }
}

async function writeSupportDisk(kind, organizationId, rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    try {
        const filePath = supportDiskPath(kind, organizationId);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, JSON.stringify({ at: Date.now(), rows }));
    } catch (error) {
        console.warn(`[ZohoSupport] Could not save ${kind} cache:`, error?.message || error);
    }
}

export async function fetchLocations() {
    const organizationId = String(getZohoOrganizationId() || '').trim() || 'default';
    const cached = await readSupportDisk('locations', organizationId);
    if (cached.length) return cached;

    try {
        const data = await requestZohoBooks('/locations', {
            params: {
                filter_by: 'Status.Active',
            },
            timeout: 30000,
        });

        let locations = [];
        if (Array.isArray(data?.locations)) locations = data.locations;
        else if (Array.isArray(data?.locations?.locations)) locations = data.locations.locations;

        if (locations.length) {
            await writeSupportDisk('locations', organizationId, locations);
            return locations;
        }
    } catch (error) {
        // Locations require ZohoBooks.settings.READ. A rate limit must not fan out into more Zoho calls.
        console.warn('[ZohoLocations] Failed:', error?.message || error);
        if (isZohoBooksRateLimitError(error)) return [];
    }

    try {
        const fallback = await fetchLocationsFromRecords();
        if (fallback.length) {
            console.warn(`[ZohoLocations] Using ${fallback.length} location(s) from payments/bills`);
            await writeSupportDisk('locations', organizationId, fallback);
        }
        return fallback;
    } catch (error) {
        console.warn('[ZohoLocations] Fallback failed:', error?.message || error);
        return [];
    }
}

const DEFAULT_PAYMENT_MODES = [
    'Cash',
    'Check',
    'Bank Transfer',
    'Credit Card',
    'Bank Remittance',
    'Others',
];

function normalizePaymentModeName(value) {
    const name = String(value ?? '').trim();
    if (!name) return '';
    // Zoho sometimes returns lowercase tokens (cash, banktransfer).
    const compact = name.toLowerCase().replace(/[\s_-]+/g, '');
    const known = {
        cash: 'Cash',
        check: 'Check',
        cheque: 'Check',
        banktransfer: 'Bank Transfer',
        creditcard: 'Credit Card',
        bankremittance: 'Bank Remittance',
        autotransaction: 'Auto Transaction',
        others: 'Others',
        other: 'Others',
    };
    return known[compact] || name;
}

function collectPaymentModes(values = []) {
    const seen = new Set();
    const modes = [];

    values.forEach((value) => {
        const name =
            typeof value === 'string'
                ? normalizePaymentModeName(value)
                : normalizePaymentModeName(
                      value?.payment_mode_name ||
                          value?.payment_mode ||
                          value?.name ||
                          value?.mode,
                  );
        if (!name) return;
        const key = name.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        modes.push(name);
    });

    return modes;
}

async function fetchPaymentModesFromPayments() {
    try {
        const data = await requestZohoBooks('/vendorpayments', {
            params: {
                page: 1,
                per_page: 200,
                sort_column: 'created_time',
            },
            timeout: 30000,
        });
        return collectPaymentModes((data?.vendorpayments || []).map((row) => row?.payment_mode));
    } catch (error) {
        console.warn('[ZohoPaymentModes] Payment fallback failed:', error?.message || error);
        return [];
    }
}

export async function fetchPaymentModes() {
    const organizationId = String(getZohoOrganizationId() || '').trim() || 'default';
    const cached = await readSupportDisk('payment-modes', organizationId);
    if (cached.length) return cached;

    try {
        const data = await requestZohoBooks('/settings/paymentmodes', {
            timeout: 30000,
        });

        const fromSettings = collectPaymentModes(
            data?.paymentmodes || data?.payment_modes || data?.data || [],
        );
        if (fromSettings.length) {
            const sorted = sortPaymentModes(fromSettings);
            await writeSupportDisk('payment-modes', organizationId, sorted);
            return sorted;
        }
    } catch (error) {
        console.warn('[ZohoPaymentModes] Failed:', error?.message || error);
    }

    const defaults = sortPaymentModes(DEFAULT_PAYMENT_MODES);
    await writeSupportDisk('payment-modes', organizationId, defaults);
    return defaults;
}

function sortPaymentModes(modes = []) {
    const rank = new Map(DEFAULT_PAYMENT_MODES.map((mode, index) => [mode.toLowerCase(), index]));
    return [...modes].sort((a, b) => {
        const aRank = rank.has(a.toLowerCase()) ? rank.get(a.toLowerCase()) : 1000;
        const bRank = rank.has(b.toLowerCase()) ? rank.get(b.toLowerCase()) : 1000;
        if (aRank !== bRank) return aRank - bRank;
        return a.localeCompare(b);
    });
}

function parsePaymentNumberParts(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return { prefix: '', number: 0, width: 1 };

    const match = raw.match(/^(.*?)(\d+)$/);
    if (!match) {
        const asNumber = Number(raw);
        return {
            prefix: '',
            number: Number.isFinite(asNumber) ? asNumber : 0,
            width: raw.length || 1,
        };
    }

    return {
        prefix: match[1],
        number: Number(match[2]) || 0,
        width: match[2].length,
    };
}

/**
 * Derive the next Zoho Payment # from existing vendor payments
 * (Zoho UI auto-fills this; there is no dedicated "next number" endpoint).
 */
export async function fetchNextVendorPaymentNumber() {
    const organizationId = String(getZohoOrganizationId() || '').trim();
    const ZohoVendorPayment = (await import('../models/ZohoVendorPayment.js')).default;
    const rows = await ZohoVendorPayment.find(organizationId ? { organizationId } : {})
        .select('paymentNumber')
        .lean();

    let best = { prefix: '', number: 0, width: 1 };
    rows.forEach((payment) => {
        const parts = parsePaymentNumberParts(payment?.paymentNumber);
        if (parts.number > best.number) best = parts;
    });

    const nextNumber = best.number + 1;
    return `${best.prefix}${String(nextNumber).padStart(best.width, '0')}`;
}

/**
 * Derive the next Zoho Bill # from recent bills (same approach as payment numbers).
 */
export async function fetchNextBillNumber() {
    let best = { prefix: '', number: 0, width: 1 };
    let page = 1;
    let hasMore = true;
    // Cap to 1 page so New Bill modal opens quickly.
    const MAX_PAGES = 1;

    while (hasMore && page <= MAX_PAGES) {
        const data = await requestZohoBooks('/bills', {
            params: {
                page,
                per_page: 200,
                sort_column: 'date',
            },
            timeout: 20000,
        });

        const pageRows = Array.isArray(data?.bills) ? data.bills : [];
        pageRows.forEach((bill) => {
            const parts = parsePaymentNumberParts(bill?.bill_number);
            if (parts.number > best.number) {
                best = parts;
            }
        });

        hasMore = Boolean(data.page_context?.has_more_page) && pageRows.length > 0;
        page += 1;
    }

    const nextNumber = best.number + 1;
    return `${best.prefix}${String(nextNumber).padStart(best.width, '0')}`;
}

function formatZohoSeriesNumber(prefix, nextNumber) {
    const raw = String(nextNumber ?? '').trim();
    if (!raw) return '';
    const prefixText = String(prefix || '');
    if (prefixText && raw.startsWith(prefixText)) return raw;
    return `${prefixText}${raw}`;
}

function purchaseOrderSeriesNumber(group) {
    const rows = Array.isArray(group?.autonumbergenerations)
        ? group.autonumbergenerations
        : (Array.isArray(group?.autonumbergeneration) ? group.autonumbergeneration : []);
    const series = rows.find((row) => /purchaseorder|purchase_order/i.test(String(row?.entity_type || row?.entity || '')));
    if (!series) return '';
    return formatZohoSeriesNumber(series.prefix_string || series.prefix, series.next_number);
}

/**
 * Next purchase order number from Zoho's own series (prefix + next number).
 * Falls back to one past the highest existing purchase order number.
 */
export async function fetchNextPurchaseOrderNumber(location = null) {
    const groupId = String(location?.autonumbergenerationgroup_id || '').trim();
    try {
        const data = await requestZohoBooks('/settings/autonumbergroups', { timeout: 20000 });
        const groups = data.autonumbergenerationgroups || data.autonumbergroups || [];
        const preferred = groupId
            ? groups.find((group) => String(group.autonumbergenerationgroup_id || '') === groupId)
            : null;
        const fromPreferred = preferred ? purchaseOrderSeriesNumber(preferred) : '';
        if (fromPreferred) return fromPreferred;
        for (const group of groups) {
            const number = purchaseOrderSeriesNumber(group);
            if (number) return number;
        }
    } catch (error) {
        console.warn('[ZohoPurchaseOrderNumber] Series lookup failed:', error?.message || error);
    }

    let best = { prefix: 'PO-', number: 0, width: 1 };
    try {
        const data = await requestZohoBooks('/purchaseorders', {
            params: {
                page: 1,
                per_page: 200,
                sort_column: 'created_time',
                sort_order: 'D',
            },
            timeout: 20000,
        });
        const rows = Array.isArray(data?.purchaseorders) ? data.purchaseorders : [];
        rows.forEach((row) => {
            const parts = parsePaymentNumberParts(row?.purchaseorder_number);
            if (parts.number > best.number) best = parts;
        });
    } catch (error) {
        console.warn('[ZohoPurchaseOrderNumber] List lookup failed:', error?.message || error);
        return '';
    }
    if (!best.number) return '';
    const nextNumber = best.number + 1;
    return `${best.prefix}${String(nextNumber).padStart(best.width, '0')}`;
}

function zohoMoney(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return 0;
    return Math.round(amount * 100) / 100;
}

function estimateCustomField(row, pattern) {
    const fields = Array.isArray(row?.custom_fields) ? row.custom_fields : [];
    const match = fields.find((field) => pattern.test(String(field?.label || field?.placeholder || '')));
    return String(match?.value_formatted || match?.value || '').trim();
}

function estimateBillTo(row) {
    const address = row?.billing_address && typeof row.billing_address === 'object' ? row.billing_address : {};
    return [
        row?.customer_name,
        address.attention,
        address.address,
        address.street2,
        [address.city, address.state, address.zip].filter(Boolean).join(', '),
        address.country,
    ].map((part) => String(part || '').trim()).filter(Boolean);
}

function estimateLines(row) {
    const rows = Array.isArray(row?.line_items) ? row.line_items : [];
    return rows.map((line, index) => {
        const name = String(line?.name || '').trim();
        const detail = String(line?.description || '').trim();
        const description = detail && detail !== name
            ? [name, detail].filter(Boolean).join('\n')
            : (name || detail || '—');
        const quantity = zohoMoney(line?.quantity);
        const rate = zohoMoney(line?.rate);
        const listed = zohoMoney(line?.item_total);
        return {
            id: String(line?.line_item_id || index + 1),
            description,
            quantity,
            rate,
            amount: listed || Math.round(quantity * rate * 100) / 100,
        };
    });
}

function estimateTaxLabel(row, vatAmount, valueExclVat) {
    const taxes = Array.isArray(row?.taxes) ? row.taxes : [];
    const named = String(taxes[0]?.tax_name || '').trim();
    if (named) return named;
    if (!(vatAmount > 0) || !(valueExclVat > 0)) return 'TAX';
    const percent = Math.round((vatAmount / valueExclVat) * 1000) / 10;
    const shown = Number.isInteger(percent) ? String(percent) : percent.toFixed(1);
    return `TAX (${shown}%)`;
}

function mapZohoEstimate(row) {
    const total = zohoMoney(row?.total);
    const listedExcl = zohoMoney(row?.sub_total ?? row?.bcy_sub_total);
    const valueExclVat = listedExcl || (total ? Math.round((total / 1.05) * 100) / 100 : 0);
    const listedVat = zohoMoney(row?.tax_total);
    const vatAmount = listedVat || Math.round((total - valueExclVat) * 100) / 100;
    return {
        id: String(row?.estimate_id || '').trim(),
        number: String(row?.estimate_number || '').trim(),
        date: String(row?.date || '').slice(0, 10),
        customerId: String(row?.customer_id || '').trim(),
        customerName: String(row?.customer_name || '').trim(),
        valueExclVat,
        vatAmount,
        total,
        status: String(row?.status || '').trim(),
        projectName: estimateCustomField(row, /project/i),
        salespersonName: String(row?.salesperson_name || '').trim(),
        billTo: estimateBillTo(row),
        lines: estimateLines(row),
        taxLabel: estimateTaxLabel(row, vatAmount, valueExclVat),
        notes: String(row?.notes || '').trim(),
        terms: String(row?.terms || '').trim(),
    };
}

function normalizeQuoteNumber(value) {
    return String(value || '').trim().toLowerCase().replace(/\s+/g, '');
}

function quoteLookupError(message, statusCode) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

const ESTIMATES_AUTH_MESSAGE =
    'Zoho blocked this quotation import. This is not an ERP user permission. Reconnect Zoho from Accounts, sign in as a Zoho Books user who can view Quotes, and accept ZohoBooks.estimates.READ.';

function estimatesAuthError(error) {
    const message = String(error?.message || '');
    if (/not authorized|unauthorized|invalid oauth scope|code.?57/i.test(message)) {
        return quoteLookupError(ESTIMATES_AUTH_MESSAGE, 403);
    }
    return null;
}

export const QUOTE_DRAFT = 'This quote is a draft.';
export const QUOTE_EXPIRED = 'This quote is expired.';
export const QUOTE_VOID_OR_DECLINED = 'That Zoho quotation is void or declined.';
export const QUOTE_NOT_APPROVED = 'This quote is not approved.';
export const QUOTE_STATUS_BLOCKED = 'This quote cannot be imported.';
export const QUOTE_OLDER_THAN_THREE_MONTHS = 'This quote is more than 3 months.';

/** Zoho statuses that can be imported. "sent" is Mark as Sent. Draft and expired stay out. */
const IMPORTABLE_QUOTE_STATUSES = new Set([
    'approved',
    'sent',
    'accepted',
    'invoiced',
    'partially_invoiced',
]);

function normalizeQuoteStatus(status) {
    return String(status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function dubaiTodayKey() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Dubai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date());
}

function shiftCalendarMonths(dateKey, months) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
    if (!match) return '';
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const shifted = new Date(Date.UTC(year, month - 1 + months, 1));
    const lastDay = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0)).getUTCDate();
    const clamped = Math.min(day, lastDay);
    const result = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), clamped));
    const y = result.getUTCFullYear();
    const m = String(result.getUTCMonth() + 1).padStart(2, '0');
    const d = String(result.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/** Empty when the Zoho quote can be added. Otherwise the message to show. */
export function quoteImportBlockReason(estimate, todayKey = dubaiTodayKey()) {
    const status = normalizeQuoteStatus(estimate?.status);
    if (status === 'draft') return QUOTE_DRAFT;
    if (status === 'expired') return QUOTE_EXPIRED;
    if (status === 'void' || status === 'declined') return QUOTE_VOID_OR_DECLINED;
    if (status === 'rejected' || status === 'pending_approval' || status === 'pending') return QUOTE_NOT_APPROVED;
    if (!IMPORTABLE_QUOTE_STATUSES.has(status)) return QUOTE_STATUS_BLOCKED;
    const date = String(estimate?.date || '').slice(0, 10);
    const oldest = shiftCalendarMonths(todayKey, -3);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !oldest || date < oldest) return QUOTE_OLDER_THAN_THREE_MONTHS;
    return '';
}

function pickZohoEstimate(rows, number) {
    const wanted = normalizeQuoteNumber(number);
    const exact = (Array.isArray(rows) ? rows : []).filter(
        (row) => normalizeQuoteNumber(row?.estimate_number) === wanted,
    );
    return exact[0] || null;
}

/** Find one Zoho Books estimate by the quotation number the user typed. */
export async function fetchZohoEstimateByNumber(number, options = {}) {
    const allowClosed = Boolean(options.allowClosed);
    const needle = String(number || '').trim();
    if (!needle) throw quoteLookupError('Enter a Zoho quotation number.', 400);

    let match = null;
    try {
        const exact = await requestZohoBooks('/estimates', {
            params: { estimate_number: needle, per_page: 200 },
            timeout: 20000,
        });
        match = pickZohoEstimate(exact?.estimates, needle);
    } catch (error) {
        const blocked = estimatesAuthError(error);
        if (blocked) throw blocked;
        console.error('[ZohoEstimates] Number filter failed:', error?.message || error);
    }

    if (!match) {
        try {
            const searched = await requestZohoBooks('/estimates', {
                params: { search_text: needle, per_page: 200 },
                timeout: 20000,
            });
            match = pickZohoEstimate(searched?.estimates, needle);
        } catch (error) {
            const blocked = estimatesAuthError(error);
            if (blocked) throw blocked;
            throw error;
        }
    }

    if (!match?.estimate_id) {
        throw quoteLookupError('No Zoho quotation found for that number.', 404);
    }
    if (!allowClosed && /^(void|declined)$/i.test(String(match.status || '').trim())) {
        throw quoteLookupError(QUOTE_VOID_OR_DECLINED, 400);
    }

    try {
        const detail = await requestZohoBooks(`/estimates/${match.estimate_id}`, { timeout: 20000 });
        if (detail?.estimate) match = { ...match, ...detail.estimate };
    } catch (error) {
        console.error('[ZohoEstimates] Detail lookup failed, using the list row:', error?.message || error);
    }

    const mapped = mapZohoEstimate(match);
    if (!mapped.id || !mapped.number) {
        throw quoteLookupError('No Zoho quotation found for that number.', 404);
    }
    if (!allowClosed) {
        const blocked = quoteImportBlockReason(mapped);
        if (blocked) throw quoteLookupError(blocked, 400);
    }
    return mapped;
}

/**
 * Download the Zoho Books estimate PDF. This is the quotation document
 * (Estimate #, bill-to, lines, tax and terms) already stored in Zoho.
 */
export async function fetchZohoEstimatePdf({ estimateId = '', number = '' } = {}) {
    let id = String(estimateId || '').trim();
    const quoteNumber = String(number || '').trim();
    if (!id) {
        const estimate = await fetchZohoEstimateByNumber(quoteNumber, { allowClosed: true });
        id = String(estimate?.id || '').trim();
    }
    if (!id) throw quoteLookupError('Quotation id is required.', 400);

    const { organizationId, booksApiBase, accessToken } = await getBooksRequestContext();
    const response = await axios({
        method: 'get',
        url: `${booksApiBase}/estimates/${encodeURIComponent(id)}`,
        params: {
            organization_id: organizationId,
            accept: 'pdf',
        },
        headers: {
            Authorization: `Zoho-oauthtoken ${accessToken}`,
            Accept: 'application/pdf',
        },
        responseType: 'arraybuffer',
        timeout: 60000,
        validateStatus: () => true,
    });

    const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
    const buffer = Buffer.from(response.data || []);
    if (response.status >= 400 || !contentType.includes('pdf')) {
        let message = 'Zoho did not return a PDF for this quotation.';
        try {
            const parsed = JSON.parse(buffer.toString('utf8'));
            if (parsed?.message) message = parsed.message;
        } catch {
            /* keep default */
        }
        const blocked = estimatesAuthError({ message });
        if (blocked) throw blocked;
        throw quoteLookupError(message, response.status === 404 ? 404 : 502);
    }

    const disposition = String(response.headers?.['content-disposition'] || '');
    const match = disposition.match(/filename\*?=(?:UTF-8''|")?([^\";]+)/i);
    const rawName = match?.[1] ? decodeURIComponent(match[1].replace(/"/g, '')) : '';
    const safeNumber = (quoteNumber || id).replace(/[^\w.-]+/g, '-');
    const filename = rawName || `Quotation-${safeNumber}.pdf`;
    return { buffer, filename, contentType: 'application/pdf' };
}

/** Zoho Books estimates are the quotations imported onto a work order. */
export async function fetchZohoEstimates() {
    const estimates = [];
    let page = 1;
    let hasMore = true;
    while (hasMore && page <= 3) {
        const data = await requestZohoBooks('/estimates', {
            params: { page, per_page: 200, sort_column: 'date' },
            timeout: 20000,
        });
        const rows = Array.isArray(data?.estimates) ? data.estimates : [];
        estimates.push(...rows);
        hasMore = Boolean(data?.page_context?.has_more_page) && rows.length > 0;
        page += 1;
    }
    return estimates
        .map(mapZohoEstimate)
        .filter((row) => row.id && row.number && !/void|declined/i.test(row.status));
}
