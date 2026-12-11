const ApiError = require('./ApiError');

// Hanya kode yang jelas berasal dari input klien atau konflik data yang dipetakan
const PG_ERRORS = {
  '23505': [409, 'Data sudah ada. Periksa kembali data yang dikirim.'],
  '23503': [409, 'Data masih terhubung dengan data lain.'],
  '23502': [400, 'Ada data wajib yang belum diisi.'],
  '23514': [400, 'Data tidak memenuhi aturan yang berlaku.'],
  '22P02': [400, 'Format data tidak valid.'],
  '22001': [400, 'Panjang data melebihi batas.'],
  '22003': [400, 'Nilai data di luar batas yang diizinkan.'],
};

// Kembalikan ApiError untuk kode PostgreSQL yang dikenali, selain itu null
function mapPgError(err) {
  const entry = err && PG_ERRORS[err.code];
  return entry ? new ApiError(entry[0], entry[1]) : null;
}

module.exports = { mapPgError };