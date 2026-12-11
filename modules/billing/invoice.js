const ApiError = require('../../utils/ApiError');
const { addMonths, addDays } = require('../../utils/datetime');

// Nama constraint unik pada tabel invoices
const CONTRACT_PERIOD_CONSTRAINT = 'invoices_contract_period_unique';
const INVOICE_NUMBER_CONSTRAINT = 'invoices_invoice_number_key';

// Terbitkan SATU invoice bulanan untuk kontrak (wajib dipanggil dalam transaksi)
async function issueInvoice(contract, client) {
  if (!client) throw new Error('issueInvoice wajib dipanggil dalam transaksi (param client).');
  const periodStart = contract.next_due_date;
  if (!periodStart || !contract.monthly_rate) {
    throw new ApiError(500, 'Data kontrak tidak lengkap untuk penerbitan invoice.');
  }

  // Jangan melewati end_date (kontrak rolling tanpa end_date = boleh terus)
  if (contract.end_date && periodStart > contract.end_date) return null;

  // Validasi tidak ada invoice belum lunas
  const open = await client.query(
    `SELECT id FROM invoices WHERE contract_id = $1 AND status IN ('unpaid', 'pending') LIMIT 1`,
    [contract.id]
  );
  if (open.rows.length > 0) return null;

  const periodEnd = addDays(addMonths(periodStart, 1), -1);
  const ym = periodStart.slice(0, 7).replace('-', '');
  let seq = (await client.query(
    `SELECT count(*)::int AS n FROM invoices WHERE contract_id = $1`,
    [contract.id]
  )).rows[0].n + 1;

  // Nomor urut bisa bentrok saat invoice diterbitkan bersamaan; retry sekali.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const invoiceNumber = `INV-${ym}-${contract.id}-${seq}`;
    await client.query('SAVEPOINT invoice_insert');
    try {
      const inv = (await client.query(
        `INSERT INTO invoices (invoice_number, contract_id, period_start, period_end, due_date, amount)
         VALUES ($1, $2, $3, $4, $3, $5)
         RETURNING id, invoice_number, contract_id, period_start, period_end, due_date,
                   amount, status, issued_at`,
        [invoiceNumber, contract.id, periodStart, periodEnd, Number(contract.monthly_rate)]
      )).rows[0];

      // Item invoice: sewa bulanan
      await client.query(
        `INSERT INTO invoice_items (invoice_id, item_type, description, quantity, unit_price, subtotal)
         VALUES ($1, 'rent', $2, 1, $3, $3)`,
        [inv.id, `Sewa kamar periode ${periodStart} s/d ${periodEnd}`, inv.amount]
      );

      await client.query('RELEASE SAVEPOINT invoice_insert');
      return inv;
    } catch (err) {
      // Kembalikan transaksi ke state sebelum insert agar tetap bisa dilanjutkan
      await client.query('ROLLBACK TO SAVEPOINT invoice_insert');
      // (contract_id, period_start) sudah ada: invoice dianggap sudah terbit
      if (err.code === '23505' && err.constraint === CONTRACT_PERIOD_CONSTRAINT) return null;
      // invoice_number bentrok: naikkan nomor urut dan coba sekali lagi
      if (err.code === '23505' && err.constraint === INVOICE_NUMBER_CONSTRAINT && attempt === 0) {
        seq += 1;
        continue;
      }
      throw err;
    }
  }
}

module.exports = { issueInvoice };