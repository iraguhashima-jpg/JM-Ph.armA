import axios from 'axios';
const baseURL = (
  import.meta.env.VITE_API_BASE?.trim() ||
  (import.meta.env.PROD ? 'https://jm-ph-arma.onrender.com/api' : '/api')
).replace(/\/+$/, '');

const api = axios.create({
  baseURL,
  withCredentials: true,
  timeout: 15000
});

api.interceptors.response.use(
  (r) => r,
  (err) => {
    if (err.response?.status === 401) {
      window.dispatchEvent(new CustomEvent('mediflow-unauthorized'));
    }
    return Promise.reject(err);
  }
);

export default api;
