function listCart() {
  return [{ name: 'Keyboard', price: 89.5 }];
}

function health() {
  return { ok: true };
}

const TODO = 'add authentication before exposing /cart';
export default {
  'GET /cart': listCart,
  'GET /health': health,
};
