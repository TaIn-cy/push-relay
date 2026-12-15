<template>
  <Login v-if="isLogin" />
  <Admin v-else />
</template>

<script setup>
import Login from './views/Login.vue';
import Admin from './views/Admin.vue';

const path = location.pathname;
const isLogin = path.startsWith('/login') || !path.startsWith('/admin');
if (!isLogin && !path.startsWith('/admin')) {
  location.replace('/login');
}
</script>
