package com.androtesting.host.net

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.util.Log
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException
import androidx.credentials.exceptions.NoCredentialException
import com.androtesting.host.R
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException

/**
 * "Continue with Google": Google shows its own account sheet and hands us a signed statement of
 * who the host is. Our server checks it and gives this phone its access. No password is ever
 * seen or kept. The client ID comes from the server, so this app needs no rebuild to change it.
 */
object GoogleSignIn {

    private const val TAG = "GoogleSignIn"

    /** Null when signed in; "" when the host closed the sheet; else a message to show. */
    suspend fun signIn(context: Context): String? {
        val client = ServerClient(context)
        return try {
            val start = withContext(Dispatchers.IO) { client.startSignIn() }
            val option = GetSignInWithGoogleOption.Builder(start.clientId).setNonce(start.nonce).build()
            val credential = CredentialManager.create(context).getCredential(
                context.activity(), GetCredentialRequest.Builder().addCredentialOption(option).build(),
            ).credential
            check(credential is CustomCredential && credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL)
            val token = GoogleIdTokenCredential.createFrom(credential.data).idToken
            withContext(Dispatchers.IO) { client.signIn(token, start.nonce) }
            null
        } catch (e: CancellationException) {
            throw e
        } catch (e: GetCredentialCancellationException) {
            Log.w(TAG, "closed: ${e.message}") // Google also says "cancelled" when the app is not registered with it
            ""
        } catch (e: NoCredentialException) {
            Log.w(TAG, "no account: ${e.message}")
            context.getString(R.string.signin_no_account)
        } catch (e: GetCredentialProviderConfigurationException) {
            Log.w(TAG, "no Google services: ${e.message}")
            context.getString(R.string.signin_no_google)
        } catch (e: GetCredentialException) {
            Log.w(TAG, "${e.type}: ${e.message}")
            context.getString(R.string.signin_failed)
        } catch (e: ServerRefusedException) {
            sentence(e.message)
        } catch (e: ServerBusyException) {
            sentence(e.message)
        } catch (e: IOException) {
            Log.w(TAG, "$e")
            context.getString(R.string.signin_offline)
        } catch (e: Exception) {
            Log.w(TAG, "sign-in", e)
            context.getString(R.string.signin_failed)
        }
    }

    private fun sentence(s: String?) = s.orEmpty().replaceFirstChar { it.uppercase() } + "."

    private tailrec fun Context.activity(): Activity = when (this) {
        is Activity -> this
        is ContextWrapper -> baseContext.activity()
        else -> error("sign-in needs a screen")
    }
}
