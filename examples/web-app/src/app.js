import { formatPrice } from './format.js';

const cart = [
  { name: 'Keyboard', price: 89.5 },
  { name: 'Cable', price: 9.99 },
];

const TODO = 'load the cart from the API service instead of a constant';
export function render(root) {
  root.innerHTML = cart.map((item) => `<li>${item.name} ${formatPrice(item.price)}</li>`).join('');
}
