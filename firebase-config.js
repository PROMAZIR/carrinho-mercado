'use strict';

const firebaseConfig = {
  apiKey: 'AIzaSyBCiga7qilKAOttdjkcvycoq4if-RfoXrE',
  authDomain: 'mercado-facil-2026.firebaseapp.com',
  projectId: 'mercado-facil-2026',
  storageBucket: 'mercado-facil-2026.firebasestorage.app',
  messagingSenderId: '819233074275',
  appId: '1:819233074275:web:fe0d714b0f6c1bbe461c56',
  measurementId: 'G-T8L3Q226BX'
};

window.mercadoFirebase = {
  config: firebaseConfig,
  app: null,
  analytics: null,
  auth: null,
  db: null
};

if (window.firebase) {
  window.mercadoFirebase.app = firebase.initializeApp(firebaseConfig);

  if (firebase.auth) {
    window.mercadoFirebase.auth = firebase.auth();
  }

  if (firebase.firestore) {
    window.mercadoFirebase.db = firebase.firestore();
    window.mercadoFirebase.db.enablePersistence({ synchronizeTabs: true })
      .catch((error) => console.warn('Persistencia offline do Firestore indisponivel:', error));
  }

  if (firebase.analytics && firebase.analytics.isSupported) {
    firebase.analytics.isSupported()
      .then((supported) => {
        if (supported) window.mercadoFirebase.analytics = firebase.analytics();
      })
      .catch((error) => console.warn('Analytics indisponivel:', error));
  }
} else {
  console.warn('Firebase SDK nao carregado.');
}
