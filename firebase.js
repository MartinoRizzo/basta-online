import { initializeApp } from 'firebase/app';
import { getDatabase } from 'firebase/database';
import { getAuth, signInAnonymously } from 'firebase/auth';

const firebaseConfig = {
  apiKey: 'AIzaSyBFlPM9Mhslprc3MADwmWugkFO04R--oW0',
  authDomain: 'basta-online-c084c.firebaseapp.com',
  databaseURL: 'https://basta-online-c084c-default-rtdb.firebaseio.com',
  projectId: 'basta-online-c084c',
  storageBucket: 'basta-online-c084c.firebasestorage.app',
  messagingSenderId: '626393323401',
  appId: '1:626393323401:web:d5c380bbe9f6f426eab358'
};

const app = initializeApp(firebaseConfig);
export const db = getDatabase(app);
export const auth = getAuth(app);

export async function conectarFirebase() {
  const result = await signInAnonymously(auth);
  console.log('Conectado a Firebase:', result.user.uid);
  return result.user;
}
