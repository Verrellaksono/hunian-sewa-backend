// Amankan karakter khusus LIKE agar pencarian memakai teks apa adanya
function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => '\\' + ch);
}

module.exports = { escapeLike };
